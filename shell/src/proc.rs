// 进程启动的公共小工具。
//
// 为什么需要它：本程序是 GUI 进程（没有控制台），Windows 上 `Command::new` 起一个控制台程序
// （reg / tasklist / taskkill / netstat / powershell / rundll32）时，系统会给子进程新建一个
// 控制台窗口并在整个运行期间显示 —— 用户看到的就是「命令窗口一闪」。
// 加上 `CREATE_NO_WINDOW` 才是真正的后台执行。

/// 给 `std::process::Command` 加「不要窗口」的能力。
pub trait Quiet {
    fn quiet(&mut self) -> &mut Self;
}

impl Quiet for std::process::Command {
    fn quiet(&mut self) -> &mut Self {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // CREATE_NO_WINDOW
            self.creation_flags(0x0800_0000);
        }
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quiet_still_runs_a_command() {
        // 只是确认包装之后命令还能正常跑（Windows 上传送门生效与否由 `creation_flags` 保证）。
        #[cfg(windows)]
        let mut c = {
            let mut c = std::process::Command::new("cmd");
            c.args(["/C", "exit 0"]);
            c
        };
        #[cfg(not(windows))]
        let mut c = {
            let mut c = std::process::Command::new("true");
            c
        };
        let ok = c
            .quiet()
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        assert!(ok);
    }
}
