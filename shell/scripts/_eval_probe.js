const out = {};
out.testProviders = await window.lgw.gwTestProviders(['mock', 'mock-slow']);
out.fetchCatalog = await window.lgw.gwFetchCatalog('mock');
out.fetchModels = await window.lgw.gwFetchModels('mock', {});
out.measure = await window.lgw.gwMeasureModels('mock', ['mock-alpha', 'mock-beta']);
return JSON.stringify(out);
