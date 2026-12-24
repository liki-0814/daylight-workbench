import http from 'node:http';
import {networkFetch} from './shared/network.js';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {createPiConfig} from '../cli/pi-config.js';
import {createProxyTools} from './shared/tools.js';
import {ModelRouter} from './shared/router.js';
import {RequestRecords} from './shared/request-records.js';
import {TokenCalibration} from './shared/token-calibration.js';
import {createViewSettings} from './shared/view-settings.js';
import {SourceState} from './shared/source-state.js';
import {readJson,writeJson,serial} from './shared/store.js';
import {createModelMetadata} from './shared/model-metadata.js';
import {createProviders} from './providers.js';
import {FileAccountStore,hasCleanupPending,isProductionDataDir} from './shared/credential-files.js';
import {createGateway,fail} from './gateway.js';
import {createMediaJobs} from './shared/media-jobs.js';
import {createManagement,createLegacyReader} from './management.js';
export {send,readBody,equalSecret} from './gateway.js';

export async function createProxyService({ dataDir, fetchImpl = networkFetch, config: overrides = {}, provider: injectedProvider, agyProvider, grokProvider, includeGrok = false, includeAgy = false, includeGateway = false, codexProvider, kimiProvider, copilotProvider, qwenworkProvider, workbuddyProvider, qoderCNProvider, customSources, getManagementPort = () => Number(process.env.PORT || 4318), piOptions = {}, pricingOptions = {} } = {}) {
  const metadata=createModelMetadata({dataDir,fetchImpl,enabled:!injectedProvider,...pricingOptions});
  const registry=createProviders({dataDir,fetchImpl,config:overrides,provider:injectedProvider,agyProvider,grokProvider,includeGrok,includeAgy,includeGateway,codexProvider,kimiProvider,copilotProvider,qwenworkProvider,workbuddyProvider,qoderCNProvider,customSources,metadata,getPort:()=>settings.port,getManagementPort});
  const {config,accounts,custom,providers,qoder:provider}=registry;
  const directory=path.dirname(config.accountFile),serviceFile=path.join(directory,'service.json'),usageFile=path.join(directory,'usage.json');
  const viewSettings=createViewSettings(path.join(directory,'view.json'));
  registry.setHiddenSources((await viewSettings.read()).hiddenSources);
  const {routingProviders}=registry;
  const sourceState = new SourceState();
  let records;
  const router = new ModelRouter(routingProviders, {
    routesFile: path.join(directory, 'model-routes.json'), cacheRoutesMs: 300000,
    onCatalog: (id, models, error, provider) => { sourceState.checked(id, provider, models, error); if(!error&&models)records?.setModelCatalog(id,models.map(model=>({...model,referencePricing:metadata.referencePricing(id,model)}))); if (error && error.status !== 401) scheduleCatalogRetry(); },
    getSourceHealth: () => sources(),
    retrySource: (id, model) => id.startsWith('custom:') ? management.testCustom(id.slice(7), model) : undefined,
  });
  const listModels=(id,refresh=false)=>router.refreshSource(id,refresh);
  let catalogRetry, catalogAttempts = 0, retiring = false;
  function scheduleCatalogRetry() {
    if (retiring || catalogRetry || catalogAttempts >= 4) return;
    catalogRetry = setTimeout(() => {
      catalogRetry = null;
      const failed = Object.keys(router.errors);
      if (!failed.length || retiring) { catalogAttempts = 0; return; }
      catalogAttempts++;
      for (const id of failed) router.failedAt.delete(id);
      Promise.allSettled(failed.map(id => listModels(id))).finally(() => { if (Object.keys(router.errors).length) scheduleCatalogRetry(); else catalogAttempts = 0; });
    }, 2000);
    catalogRetry.unref?.();
  }
  let settings = await readJson(serviceFile, { port: 4319, autoStart: false, apiKey: randomBytes(32).toString('hex') });
  if (!Number.isInteger(settings.port) || settings.port < 1024 || settings.port > 65535 || typeof settings.autoStart !== 'boolean' || !/^[a-f0-9]{64}$/.test(settings.apiKey)) throw new Error('代理配置无效，原文件已保留');
  await writeJson(serviceFile, settings);
  await custom?.migrateCredentials?.().catch(()=>{});
  await registry.sync();
  records = await RequestRecords.load(usageFile);
  const sources = async () => {
    const account = await accounts.load();
    await providers['qoder-cn']?.accounts?.load().catch(()=>{});
    if (!injectedProvider && registry.snapshot('qoder').catalogIdentityKey !== account?.id) {
      sourceState.invalidate('qoder');
      if (router.catalogs.has('qoder')) router.invalidateSource('qoder');
    }
    return sourceState.snapshot(providers, custom ? await custom.list() : [], records.rows, router.conflicts,registry.snapshot,registry.isVisible);
  };
  let listener, state = 'stopped', startedAt = null, lastError = '';
  const mutate = serial(), active = new Set(), finishing = new Set();
  const calibration=await TokenCalibration.load(path.join(dataDir,'proxy/token-estimates.json'));
  const jobs=createMediaJobs(dataDir);
  const gateway=createGateway({getSettings:()=>settings,router,registry:{providers:routingProviders,execute:registry.execute},sourceState,records,active,finishing,calibration,jobs});
  const status = async () => {
    const account = await accounts.load();
    await providers['qoder-cn']?.accounts?.load().catch(()=>{});
    return { state, startedAt, activeRequests: active.size, port: settings.port, autoStart: settings.autoStart,
      credentialCleanupPending: hasCleanupPending(dataDir),
      baseUrl: `http://127.0.0.1:${settings.port}/v1`, lastError,
      node: { path: process.execPath, version: process.version },
      account: account ? { uid: account.credential.uid, organization: account.credential.organizationName, plan: account.credential.plan } : null,
      sources: Object.fromEntries(Object.keys(providers).map(id=>{const snapshot=registry.snapshot(id);return[id,{connected:snapshot.connected&&!router.errors[id],error:snapshot.error||router.errors[id],identityKey:snapshot.identityKey}];})),
      conflicts: router.conflicts || [],
      login: provider.auth?.pending ? {url:provider.auth.pending.url,expiresAt:provider.auth.pending.expiresAt} : null };
  };
  async function start() {
    if (state === 'running') return;
    state = 'starting'; lastError = '';
    try {
      if (!Object.keys(routingProviders).length) fail('请先在“显示来源”中启用至少一个模型来源',409);
      if (Object.keys(routingProviders).length===1 && routingProviders.qoder && !injectedProvider) await accounts.require();
      await Promise.any(Object.keys(routingProviders).map(id => listModels(id)));
      const server = http.createServer(gateway);
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(settings.port, '127.0.0.1', resolve); });
      listener = server; state = 'running'; startedAt = new Date().toISOString();
    } catch (error) {
      state = 'stopped'; startedAt = null;
      lastError = error.code === 'EADDRINUSE' ? `端口 ${settings.port} 已被占用，请在设置中更换端口` : !Object.keys(routingProviders).length || error.message === '请先登录 Qoder' ? error.message : '启动失败，请检查模型来源的登录状态与网络';
      fail(lastError, 409);
    }
  }
  async function stop(force = false) {
    if (!listener) return;
    if (active.size && !force) fail(`仍有 ${active.size} 个请求正在进行`, 409);
    state = 'stopping';
    for (const controller of active) controller.abort();
    const server = listener; listener = null;
    const closed = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await closed;
    await Promise.all(finishing);
    state = 'stopped'; startedAt = null;
  }
  const close = () => mutate(async () => {retiring = true; clearTimeout(catalogRetry); await pi.close();await stop(true);await registry.close();await records?.close();});
  const pi = createPiConfig({ ...piOptions, dataDir,
    getGateway: async () => ({ state, baseUrl: `http://127.0.0.1:${settings.port}/v1`, apiKey: settings.apiKey }),
    getCatalog: async force => {
      await metadata.refresh(force);
      for(const [id,rows] of router.catalogs){const next=metadata.enrich(id,rows);if(JSON.stringify(rows)!==JSON.stringify(next))router.setCatalog(id,next);}
      const definitions = await sources();
      const catalog = await (force ? router.listModels(true) : router.cachedModels());
      const failedSources = definitions.filter(s => s.enabled && router.errors[s.id]).map(s => ({ id:s.id, name:s.name, unconfigured:!router.catalogs.has(s.id) }));
      const models = catalog.filter(m => m.enabled).map(m => {
        const source = registry.snapshot(m.provider);
        const contextWindow = m.contextWindow || m.contextWindows?.find(w=>w.isDefault)?.length;
        return {
          id: m.id, name: m.displayName || m.id, source: m.provider, ...(m.aliases?.length ? {aliases:m.aliases} : {}),
          sourceName: source?.name || m.provider,
          nativeProtocols: m.nativeProtocols ?? source?.nativeProtocols,
          cost:m.cost,priceInfo:m.priceInfo,modelMetadata:m.modelMetadata,reasoningEffortsProvided:m.reasoningEffortsProvided,supportsAdaptiveThinking:m.supportsAdaptiveThinking,
          pi:{...source?.capabilities?.pi,...m.pi},
          requestOutputBudget:source?.capabilities?.piOutputBudget ?? source?.capabilities?.requestOutputBudget,
          ...(source?.kind==='custom' ? {nativeProtocol:source.nativeProtocols[0]} : {}),
          ...(contextWindow ? {contextWindow} : {}), ...(m.maxOutputTokens ? {maxOutputTokens:m.maxOutputTokens} : {}),
          ...(m.reasoningEfforts?.length || m.reasoningEffortsProvided ? {reasoningEfforts:m.reasoningEfforts||[]} : {}), ...(m.thinkingLevelMap ? {thinkingLevelMap:m.thinkingLevelMap} : {}),
          ...(typeof m.isReasoning === 'boolean' ? {isReasoning:m.isReasoning} : {}), ...(typeof m.isVL === 'boolean' ? {isVL:m.isVL} : {}),
        };
      });
      return { failedSources, modelSources:router.participatingModelSources(), models };
    },
  });
  await pi.start();
  const service={
    view:body=>mutate(async()=>{
      const saved=await viewSettings.save(body);
      for(const id of registry.setHiddenSources(saved.hiddenSources))router.invalidateSource(id);
      return saved;
    }),
    accountChange:(operation,apply)=>mutate(async()=>{if(state!=='stopped')fail(operation==='logout'?'请先停止代理再退出账号':'请先停止代理再更换账号',409);return apply();}),
    service:body=>mutate(async()=>{if(typeof body.enabled!=='boolean')fail('enabled 必须为布尔值');if(body.enabled)await start();else await stop(body.force===true);return status();}),
    settings:body=>mutate(async()=>{
      if(state!=='stopped')fail('请先停止代理再修改设置',409);
      if(!Number.isInteger(body.port)||body.port<1024||body.port>65535||typeof body.autoStart!=='boolean')fail('端口需为 1024–65535 的整数');
      const next={...settings,port:body.port,autoStart:body.autoStart};await writeJson(serviceFile,next);settings=next;lastError='';return status();
    }),
    key:()=>({apiKey:settings.apiKey}),
    'key/rotate':()=>mutate(async()=>{if(state!=='stopped')fail('请先停止代理再更换密钥',409);settings={...settings,apiKey:randomBytes(32).toString('hex')};await writeJson(serviceFile,settings);return{apiKey:settings.apiKey};}),
    check:async()=>{
      if(state!=='running')fail('请先开启代理');
      const response=await fetch(`http://127.0.0.1:${settings.port}/v1/models`,{headers:{Authorization:`Bearer ${settings.apiKey}`},signal:AbortSignal.timeout(30000)});
      if(!response.ok)fail('连接测试失败，请检查账号与网络',502);
      const result=await response.json();return{message:`连接正常，${result.data.length} 个模型可用（未发送推理请求）`};
    },
  };
  const management=createManagement({registry,router,sourceState,records,viewSettings,status,sources,service,pi,metadata,jobs,getTools:()=>tools});
  const tools=createProxyTools({dataDir,custom,discoverCustom:id=>management.discoverCustom(id,{withKeys:true}),getSources:sources,getRoutes:()=>router.routes(),call:management.call,readConfiguration:createLegacyReader(management.call)});
  const handle=management.handle;
  const initialize = () => {
    const startup = settings.autoStart ? mutate(start).catch(() => {}) : Promise.resolve();
    const discovery = !settings.autoStart ? Promise.allSettled(Object.keys(routingProviders).filter(id=>registry.snapshot(id).capabilities?.startupDiscovery===true).map(id=>listModels(id))) : Promise.resolve();
    const migration = isProductionDataDir(dataDir) ? Promise.allSettled(Object.entries(providers).map(async ([id, provider]) => {
      if (registry.isVisible(id) && (settings.autoStart || registry.snapshot(id).capabilities?.startupDiscovery)) return;
      const auth = provider.auth;
      if (auth?.accounts instanceof FileAccountStore) await auth.accounts.load();
      else await auth?.migrateSavedCredentials?.();
    })) : Promise.resolve();
    return Promise.all([startup, discovery, migration]).then(() => {});
  };
  return { handle, close, initialize, status, accounts };
}
