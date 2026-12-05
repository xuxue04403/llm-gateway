//! Windows 凭据管理器读取（keytar 存的 Generic 凭据）。
//!
//! Freebuff CLI 在 Windows 上把令牌写进凭据管理器，target 形如
//! `freebuff-cli/C:\Users\…\.config\manicode\credentials.json`。

#[cfg(windows)]
mod imp {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStrExt;

    #[repr(C)]
    struct FileTime {
        dw_low: u32,
        dw_high: u32,
    }

    #[repr(C)]
    struct CredentialW {
        flags: u32,
        type_: u32,
        target_name: *mut u16,
        comment: *mut u16,
        last_written: FileTime,
        credential_blob_size: u32,
        credential_blob: *mut u8,
        persist: u32,
        attribute_count: u32,
        attributes: *mut core::ffi::c_void,
        target_alias: *mut u16,
        user_name: *mut u16,
    }

    const CRED_TYPE_GENERIC: u32 = 1;

    #[link(name = "advapi32")]
    extern "system" {
        fn CredReadW(
            target_name: *const u16,
            type_: u32,
            flags: u32,
            credential: *mut *mut CredentialW,
        ) -> i32;
        fn CredFree(buffer: *mut core::ffi::c_void);
    }

    fn wide(s: &str) -> Vec<u16> {
        OsString::from(s).encode_wide().chain(Some(0)).collect()
    }

    /// 读一条 Generic 凭据的密码字段。
    ///
    /// keytar 在 Windows 上对 `CredentialBlob` 的编码并不稳定：有的版本写 UTF-8 字节，
    /// 有的写 UTF-16LE。这里两种都试，优先取"看起来像凭据"（可打印 ASCII）的那一种。
    pub fn read_generic_password(target: &str) -> Option<String> {
        let target = wide(target);
        let mut ptr: *mut CredentialW = std::ptr::null_mut();
        // SAFETY: 按 Win32 契约调用；ptr 由 CredReadW 分配，必须 CredFree 释放。
        let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut ptr) };
        if ok == 0 || ptr.is_null() {
            return None;
        }
        let cred = unsafe { &*ptr };
        let mut out = None;
        if !cred.credential_blob.is_null() && cred.credential_blob_size > 0 {
            let len = cred.credential_blob_size as usize;
            let bytes: &[u8] = unsafe { core::slice::from_raw_parts(cred.credential_blob, len) };

            // 1) UTF-8
            if let Ok(s) = std::str::from_utf8(bytes) {
                let s = s.trim_matches(|c: char| c == '\0' || c.is_whitespace());
                if !s.is_empty() && looks_like_secret(s) {
                    out = Some(s.to_string());
                }
            }
            // 2) UTF-16LE
            if out.is_none() && len >= 2 {
                let n = len / 2;
                let units: &[u16] = unsafe { core::slice::from_raw_parts(bytes.as_ptr() as *const u16, n) };
                let trimmed: Vec<u16> = units.iter().copied().take_while(|c| *c != 0).collect();
                if let Ok(s) = String::from_utf16(&trimmed) {
                    let s = s.trim().to_string();
                    if !s.is_empty() {
                        out = Some(s);
                    }
                }
            }
        }
        unsafe { CredFree(ptr as *mut core::ffi::c_void) };
        out
    }

    /// 凭据本体基本是可见 ASCII（JWT / 十六进制 / base64）。
    fn looks_like_secret(s: &str) -> bool {
        s.chars().all(|c| c.is_ascii_graphic()) && s.len() >= 8
    }
}

#[cfg(windows)]
pub use imp::read_generic_password;

#[cfg(not(windows))]
pub fn read_generic_password(_target: &str) -> Option<String> {
    None
}
