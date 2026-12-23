(function () {
  'use strict';
  if (globalThis.__grokFirstLoaded) return;
  globalThis.__grokFirstLoaded = true;
  const workerNonce = new URLSearchParams(location.hash.slice(1)).get('xgrok-worker');
  // Old releases left marked worker pages behind. They must never start a new
  // request after upgrading to the API-only release.
  if (workerNonce) return;

  const Core = XGrokCore, Layout = GrokFirstOverlayLayout, UI = GrokFirstUI;
  const DOM = Core.DOM || globalThis.SuperXXDOM;
  const postArticles = (scope=document) => DOM?.articles ? DOM.articles(scope) : Array.from(scope.querySelectorAll('article[data-testid="tweet"]')).filter(article=>!article.parentElement?.closest('article[data-testid="tweet"]'));
  const primaryColumn = () => DOM?.primary ? DOM.primary(document) : document.querySelector('[data-testid="primaryColumn"]');
  const sidebarColumn = primary => DOM?.sidebar ? DOM.sidebar(primary) : document.querySelector('[data-testid="sidebarColumn"]');
  const postShell = article => DOM?.shell?.(article) || article;
  const postRow = article => DOM?.row?.(article) || article.closest('[data-testid="cellInnerDiv"]') || article;
  const modernPost = article => Boolean(DOM?.isModern?.(article));
  const inGrokDrawer = article => Boolean(article.closest?.('[data-testid="GrokDrawer"], [data-testid="grokDrawer"]'));
  function nativeEntryCurrent(entry) {
    if(inGrokDrawer(entry.article))return false;
    if(!modernPost(entry.article))return true;
    const url=DOM?.postURL?.(entry.article),id=Core.canonicalPostUrl(url)?.match(/\/status\/(\d+)$/)?.[1];
    if(id&&String(entry.post.id)===id)return true;
    scheduleScan();return false;
  }
  function pageRouteKey() {
    // Modern X changes a reply dialog's target through the query while keeping
    // /compose/post mounted. Sharing/tracking query parameters are irrelevant.
    const path=location.pathname;
    if(!/^\/(?:i\/)?compose\/(?:post|tweet)(?:\/|$)/i.test(path))return path;
    const target=new URLSearchParams(location.search||'').get('in_reply_to');
    return /^\d+$/.test(target||'')?path+'?in_reply_to='+target:path;
  }
  let xUILanguage = UI.normalizeLanguage(document.documentElement.getAttribute('lang') || navigator.language || 'en');
  let uiLanguage = UI.resolveLanguage('auto',xUILanguage);
  const t = (key, vars) => UI.t(key, uiLanguage, vars);
  let settings = Core.DEFAULT_SETTINGS, providerReady = false, connected = false, port, used = 0, collapsed = false;
  let lastPath = pageRouteKey(), scanTimer, reconnectTimer, handshakeTimer, dwellTimer, dwellDeadline=0, needsPageRefresh = false;
  let hasConfig=false,workerSleeping=false,awaitingConfig=false,reconnectFailures=0,xModalBlocked=false,pageSuspended=false;
  let oauthState={},credentialIdentity='',taskRevision;
  let draftComposer;
  const hoverChecks=new Map();
  let hoverBlockedUntil=0;
  let triggerGuideCompleted=false,triggerGuideCompletionPending=false,triggerGuideDismissed=false,triggerGuideEntry=null;
  const triggerMode=()=>Core.triggerMode(settings);
  const triggerPageURL=()=>new URL(location.pathname,location.href).href;
  const explicitRequest=request=>request?.task==='analysis'&&['manual','recheck'].includes(request.triggerKind);
  const wakeActions=new Map(),wakeControls=new Map();
  const entries = new Map(), detachedEntries = new Set(), requests = new Map(), visible = new Set();
  // Reading a saved answer is independent of permission to start paid work.
  // Keep these probes separate from generation, progress and keepalive state.
  const cacheLookups = new Map();
  // X virtualizes the timeline. Keep live subscriptions and a bounded set of
  // recent cards when their native article is temporarily removed or recycled.
  const allEntries=()=>[...entries.values(),...detachedEntries];
  const historySeen = new Set(),historyPending=new Map();
  let historyEnabled = true, historyEpoch = 0, historyLoaded = false,historyRetryAt=0;
  const queue = new Core.BoundedPostQueue({capacity:Infinity});
  // The full-height rail and aligned rows are out of flow. X's columns and
  // articles remain untouched.
  const overlay = document.createElement('grok-first-overlay');
  overlay.id = 'grokfirst-overlay';
  overlay.dataset.version=chrome.runtime.getManifest?.()?.version||'development';
  const overlayShadow = overlay.attachShadow({mode:'open'});
  const overlayStyle = document.createElement('style');
  const symbolURL=chrome.runtime.getURL('assets/superx-symbol.svg');
  overlayStyle.textContent = `
    :host{all:initial;position:fixed;inset:0;display:block;overflow:hidden;pointer-events:none;z-index:2;contain:layout style paint;isolation:isolate;}
    :host([hidden]){display:none!important;}
    .rail{position:absolute;box-sizing:border-box;pointer-events:auto;background:var(--gf-bg,#000);}
    /* Keep this edge above the opaque header and rows. The rail itself must not
       create a stacking context, so the line remains continuous at the corner. */
    .rail::after{content:'';position:absolute;top:0;bottom:0;right:0;width:0;border-right:1px solid var(--gf-border,#2f3336);z-index:3;pointer-events:none;}
    .rail-head{position:absolute;z-index:2;display:flex;align-items:center;gap:6px;min-width:0;box-sizing:border-box;padding:0 12px;overflow:hidden;background:var(--gf-bg,#000);color:var(--gf-fg,#e7e9ea);border-bottom:1px solid var(--gf-border,#2f3336);font:700 17px/20px var(--gf-font,system-ui);pointer-events:auto;}
    .rail-head strong{display:flex;align-items:center;gap:7px;flex:1;min-width:0;overflow:hidden;white-space:nowrap;}.rail-brand-name{min-width:0;overflow:hidden;text-overflow:ellipsis;}.brand-symbol{display:block;flex:none;width:20px;height:20px;background-color:currentColor;-webkit-mask:url(${JSON.stringify(symbolURL)}) center/contain no-repeat;mask:url(${JSON.stringify(symbolURL)}) center/contain no-repeat;mask-mode:alpha;}.rail-head button,.rail-expand{display:flex;align-items:center;justify-content:center;box-sizing:border-box;height:32px;font:400 13px/20px var(--gf-font,system-ui);padding:0 8px;border:0;background:transparent;color:var(--gf-accent,#1d9bf0);cursor:pointer;flex-shrink:0;}.rail-head button:hover,.rail-language:hover,.rail-expand:hover{background:rgba(127,127,127,.12);}.rail-head button:focus-visible,.rail-language:focus-visible,.rail-expand:focus-visible{outline:2px solid var(--gf-accent,#1d9bf0);outline-offset:-2px;}
    .rail-language-control{position:relative;width:104px;max-width:35%;min-width:0;flex-shrink:1;height:32px;}.rail-language{appearance:none;box-sizing:border-box;width:100%;height:32px;font:400 13px/20px var(--gf-font,system-ui);color:var(--gf-fg,#e7e9ea);color-scheme:var(--gf-scheme,dark);background:transparent;border:0;min-width:0;padding:0 26px 0 8px;text-align:right;text-align-last:right;cursor:pointer;}.rail-language option{text-align:start;text-align-last:auto;background:var(--gf-bg,#000);color:var(--gf-fg,#e7e9ea);}.language-chevron{position:absolute;top:50%;right:8px;transform:translateY(-50%);width:12px;height:12px;color:var(--gf-muted,#71767b);pointer-events:none;}.rail-head[data-compact=true] strong{display:none;}.rail-head[data-compact=true] .rail-language-control{flex:1;max-width:none;}
    .rail-head .rail-collapse,.rail-expand{width:32px;padding:0;}.rail-collapse svg,.rail-expand svg{width:18px;height:18px;display:block;}.rail-expand{position:absolute;z-index:2;box-sizing:border-box;border:1px solid var(--gf-border,#2f3336);background:var(--gf-bg,#000);pointer-events:auto;}
    .rail-expand-mark{display:flex;align-items:center;justify-content:center;width:20px;height:20px;color:var(--gf-fg,#e7e9ea);}
    .rail-head .rail-settings,.rail-head .rail-history{width:32px;padding:0;}.rail-settings svg,.rail-history svg{width:18px;height:18px;display:block;}
    .rail[hidden],.rail-head[hidden],.rail-expand[hidden]{display:none!important;}
    .rail-separators{position:absolute;z-index:2;overflow:hidden;pointer-events:none;}
    .rail-separators[hidden]{display:none!important;}
    .rail-separator{position:absolute;left:0;right:0;pointer-events:none;background:var(--gf-border,#2f3336);}
    .trigger-guide{position:absolute;z-index:4;box-sizing:border-box;width:248px;max-width:calc(100vw - 24px);padding:12px 32px 12px 14px;border:1px solid var(--gf-border,#2f3336);border-radius:12px;background:var(--gf-bg,#000);color:var(--gf-fg,#e7e9ea);box-shadow:0 4px 20px rgba(0,0,0,.2);font:400 13px/1.5 var(--gf-font,system-ui);pointer-events:none;}
    .trigger-guide[hidden]{display:none!important;}.trigger-guide::before{content:'';position:absolute;top:-5px;left:var(--guide-arrow,200px);width:8px;height:8px;background:inherit;border-top:1px solid var(--gf-border,#2f3336);border-left:1px solid var(--gf-border,#2f3336);transform:rotate(45deg);}
    .trigger-guide[data-placement=above]::before{top:auto;bottom:-5px;transform:rotate(225deg);}.guide-copy{position:relative;margin:0;overflow-wrap:anywhere;text-wrap:balance;}.guide-dismiss{position:absolute;top:5px;right:5px;display:grid;place-items:center;box-sizing:border-box;width:24px;height:24px;padding:0;border:0;border-radius:50%;background:transparent;color:var(--gf-muted,#71767b);cursor:pointer;pointer-events:auto;font:400 18px/1 var(--gf-font,system-ui);}.guide-dismiss:hover{background:rgba(127,127,127,.12);color:var(--gf-fg,#e7e9ea);}.guide-dismiss:focus-visible{outline:2px solid var(--gf-accent,#1d9bf0);outline-offset:1px;}
    grok-first-card{position:absolute;z-index:1;display:block;box-sizing:border-box;pointer-events:auto;overflow:hidden;}
    grok-first-card[hidden]{display:none!important;}
  `;
  overlayShadow.append(overlayStyle);
  const rail=node('aside','rail');
  const railHeader=node('header','rail-head'),railBrand=node('strong','rail-brand'),brandMark=node('span','brand-symbol');
  brandMark.setAttribute('aria-hidden','true');railBrand.append(brandMark,node('span','rail-brand-name','SuperX'));railHeader.append(railBrand);
  const railLanguage=node('select','rail-language');
  for(const item of Core.LANGUAGES){const option=node('option','',item.value==='auto'?t('lang.auto').split(' · ')[0]:item.label);option.value=item.value;railLanguage.append(option);}
  railLanguage.value=settings.language;railLanguage.addEventListener('change',()=>{railLanguage.disabled=true;postControl({type:'SET_LANGUAGE',language:railLanguage.value});});
  const railOptions=node('button','rail-settings');railOptions.append(gear());railOptions.addEventListener('click',()=>openSettings());
  const railHistory=node('button','rail-history');railHistory.type='button';
  const historyIcon=document.createElementNS('http://www.w3.org/2000/svg','svg');historyIcon.setAttribute('viewBox','0 0 24 24');historyIcon.setAttribute('fill','none');historyIcon.setAttribute('stroke','currentColor');historyIcon.setAttribute('stroke-width','1.7');historyIcon.setAttribute('aria-hidden','true');
  const historyPath=document.createElementNS('http://www.w3.org/2000/svg','path');historyPath.setAttribute('d','M3 11a9 9 0 1 1 2.6 7.3M3 4v7h7M12 7v5l3 2');historyPath.setAttribute('stroke-linecap','round');historyPath.setAttribute('stroke-linejoin','round');historyIcon.append(historyPath);railHistory.append(historyIcon);railHistory.addEventListener('click',()=>openHistory());
  const railLanguageControl=node('div','rail-language-control'),languageChevron=chevron('down');languageChevron.classList.add('language-chevron');railLanguageControl.append(railLanguage,languageChevron);
  const railCollapse=node('button','rail-collapse');railCollapse.append(chevron('left'));railCollapse.setAttribute('aria-label','收起 SuperX');railCollapse.setAttribute('aria-expanded','true');railCollapse.title='收起右栏，停止新的分析，保留正在生成的结果';railCollapse.addEventListener('click',()=>setCollapsed(true,true));
  const railExpand=node('button','rail-expand'),expandMark=node('span','rail-expand-mark');
  expandMark.setAttribute('aria-hidden','true');expandMark.append(node('span','brand-symbol'));railExpand.append(expandMark);railExpand.setAttribute('aria-label','展开 SuperX');railExpand.setAttribute('aria-expanded','false');railExpand.title='展开 SuperX';railExpand.hidden=true;railExpand.addEventListener('click',()=>setCollapsed(false,true));
  const railSeparators=node('div','rail-separators');railSeparators.setAttribute('aria-hidden','true');
  const triggerGuide=node('section','trigger-guide'),guideCopy=node('p','guide-copy'),guideDismiss=node('button','guide-dismiss','×');
  triggerGuide.hidden=true;triggerGuide.setAttribute('role','status');triggerGuide.setAttribute('aria-live','polite');guideDismiss.type='button';
  guideDismiss.addEventListener('click',event=>{event.preventDefault();event.stopPropagation();triggerGuideDismissed=true;hideTriggerGuide();});
  triggerGuide.append(guideCopy,guideDismiss);
  railHeader.append(railLanguageControl,railHistory,railOptions,railCollapse);overlayShadow.append(rail,railHeader,railExpand,railSeparators,triggerGuide);
  refreshHeaderLanguage();
  document.body.append(overlay);
  let layoutFrame = null, themeDirty = true, themeSignature = '', themePrimary = null;
  const observedNativeCells=new Set(),observedNativeHeaders=new Set();
  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(()=>scheduleLayout()) : null;
  const observer = new IntersectionObserver(changes=>{
    for(const change of changes) {
      if(change.isIntersecting) {
        const entered=!visible.has(change.target);visible.add(change.target);
        const entry=entries.get(change.target);
        if(entered&&entry&&[...requests.values()].some(request=>request.entry===entry&&request.scrollCancellation))entry.since=Date.now();
      }
      else {visible.delete(change.target);const entry=entries.get(change.target);if(entry){forgetCacheLookup(entry,true);entry.since=0;entry.pending=false;queue.remove(entry.post.id);if(entry.status==='new')refreshCard(entry);}}
    }
    scheduleLayout();
    tick();
  },{threshold:0});
  const controlAttributes=['data-icon','aria-label','title','xlink:href'];
  const mutations = new MutationObserver(changes=>{
    changes=changes.filter(change=>change.target!==overlay&&!overlay.contains(change.target)&&!change.target?.closest?.('superx-draft-action, superx-draft-panel, superx-post-check, [data-testid="GrokDrawer"], [data-testid="grokDrawer"]'));
    changes=changes.filter(({attributeName,target})=>!controlAttributes.includes(attributeName)||
      triggerMode()==='custom'&&target.closest?.('button, [role="button"]')&&target.closest('article')&&
      !target.closest('[data-engagement-action], [role="group"]'));
    if(!changes.length)return;
    syncXModalVisibility();
    themeDirty=true;
    scheduleLayout();
    if(changes.some(change=>{
      if(change.type!=='attributes')return true;
      if(controlAttributes.includes(change.attributeName))return false;
      if(['poster','sizes','media'].includes(change.attributeName))return nativePostMediaTarget(change.target);
      return !['class','style','hidden','aria-hidden'].includes(change.attributeName)||affectsDisplayedPostBody(change.target)||affectsDisplayedPostMedia(change.target);
    }))scheduleScan();
  });
  mutations.observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['href','data-href','data-index','src','srcset','sizes','media','poster','alt','lang','datetime','data-testid','data-slot','class','style','hidden','aria-hidden','role','aria-modal','open','inert',...controlAttributes]});
  const themeObserver=new MutationObserver(changes=>{
    themeDirty=true;syncUILanguage();draftComposer?.refresh();scheduleLayout();
    if(changes.some(change=>change.target===document.documentElement&&['class','style','hidden','aria-hidden'].includes(change.attributeName)))scheduleScan();
  });
  themeObserver.observe(document.documentElement,{attributes:true,attributeFilter:['class','style','lang','hidden','aria-hidden']});
  if(document.head)themeObserver.observe(document.head,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['href','media','disabled']});
  window.addEventListener('scroll',onFeedScroll,{passive:true,capture:true});
  window.addEventListener('blur',()=>clearHoverChecks());
  const onViewportResize=()=>{themeDirty=true;scheduleLayout();scheduleScan();};
  window.addEventListener('resize',onViewportResize,{passive:true});
  window.visualViewport?.addEventListener('resize',onViewportResize,{passive:true});
  window.visualViewport?.addEventListener('scroll',onFeedScroll,{passive:true});
  const onNativeMediaReady=event=>{if(nativePostMediaTarget(event.target))scheduleScan();};
  document.addEventListener('load',onNativeMediaReady,true);
  document.addEventListener('loadedmetadata',onNativeMediaReady,true);
  for(const event of ['fullscreenchange','webkitfullscreenchange'])document.addEventListener(event,()=>{syncXModalVisibility();scheduleLayout();tick();});
  draftComposer=globalThis.SuperXDraftComposer?.create({
    core:Core,t,render:(target,text)=>GrokFirstMarkdown.render(target,text),send:message=>post(message),
    wake:()=>{if(!connected)connect();configureDraft();},onLayout:scheduleLayout,openSettings,errorKey,symbolURL
  });
  connect();
  scheduleScan();
  setInterval(tick,100);
  // A message, rather than an idle open port, keeps the MV3 worker alive during generation.
  setInterval(()=>{if((requests.size||draftComposer?.activeCount) && connected)post({type:'PING'});},15000);
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden) {
      clearHoverChecks();
      wakeActions.clear();
      // Switching tabs only pauses new work. Keep the port and subscriptions
      // so accepted answers, comments and their retries can finish in place.
      pauseUnseenRailQueue({preserveStarted:true});
    }
    else {if(!connected&&!needsPageRefresh)connect();scheduleScan();tick();}
    scheduleLayout();
  });
  window.addEventListener('pagehide',()=>{
    clearHoverChecks();
    pageSuspended=true;
    post({type:'CANCEL_ALL'});
    // disconnect() does not fire onDisconnect on this end. Detach locally
    // before BFCache freezes the document and reject any late messages.
    connectionLost();
    clearTimeout(reconnectTimer);reconnectTimer=undefined;
  });
  window.addEventListener('pageshow',event=>{
    if(!event.persisted&&!pageSuspended)return;
    pageSuspended=false;themeDirty=true;
    if(!document.hidden&&!needsPageRefresh)connect();
    scheduleScan();scheduleLayout();tick();
  });

  function invalidContext(error) {
    try {return needsPageRefresh || !chrome.runtime.id || /extension context invalidated/i.test(String(error?.message || ''));}
    catch {return true;}
  }
  function scheduleReconnect() {
    if(pageSuspended || needsPageRefresh || reconnectTimer)return;
    const delay=Math.min(30000,3000*2**Math.min(reconnectFailures++,4));
    reconnectTimer=setTimeout(()=>{reconnectTimer=undefined;if(!document.hidden)connect();},delay);
  }
  function connectionLost(error,sourcePort=port) {
    if(sourcePort && sourcePort!==port)return;
    clearHoverChecks();
    for(const entry of allEntries())forgetCacheLookup(entry,Boolean(entry.cacheLookupId));
    needsPageRefresh=invalidContext(error);
    // Chrome may suspend an idle MV3 worker. A closed idle port is not an API
    // failure and must not overwrite completed reading or restart paid work.
    const idle=hasConfig&&!awaitingConfig&&!needsPageRefresh&&!error&&!requests.size&&!draftComposer?.activeCount&&!wakeActions.size&&!wakeControls.size;
    connected=false;awaitingConfig=false;workerSleeping=idle;
    resetDwellWaits();
    clearTimeout(handshakeTimer);handshakeTimer=undefined;
    if(!idle)providerReady=false;
    const interruptionKey=needsPageRefresh?'status.refreshRequired':pageSuspended?'status.cancelled':'status.connectionLost';
    draftComposer?.connectionLost(interruptionKey);
    const previousPort=port;port=undefined;
    try {previousPort?.disconnect();}catch{/* The old context may already be gone. */}
    railLanguage.disabled=!idle;
    for(const entry of allEntries()) {
      clearRetries(entry);
      const interrupted=['queued','running','retry-wait'].includes(entry.status)||wakeActions.has(wakeKey(entry,'analysis'));
      if(interrupted){entry.status='error';entry.ui.retry.hidden=false;status(entry,interruptionKey);}
      if(['queued','running','retry-wait'].includes(entry.commentStatus)||wakeActions.has(wakeKey(entry,'comments'))){entry.commentStatus='error';entry.commentError=interruptionKey;}
      if(needsPageRefresh){
        if(entry.status==='done'&&!entry.connectionStatus)entry.connectionStatus={key:entry.statusKey,vars:entry.statusVars};
        status(entry,'status.refreshRequired');
      }
      refreshCard(entry);refreshComments(entry);
    }
    wakeActions.clear();wakeControls.clear();
    requests.clear();queue.clear();refreshHeaderLanguage();configureDraft();scheduleLayout();
    if(needsPageRefresh){clearTimeout(reconnectTimer);reconnectTimer=undefined;}
    else if(!idle)scheduleReconnect();
  }
  function post(message) {
    if(pageSuspended&&message.type!=='CANCEL_ALL')return false;
    if(!connected){if(invalidContext())connectionLost();else if(!workerSleeping)scheduleReconnect();return false;}
    try {port.postMessage(message);return true;}catch(error){connectionLost(error);return false;}
  }
  function postControl(message) {
    if(pageSuspended||needsPageRefresh)return false;
    if(workerSleeping||awaitingConfig){
      // These are user preferences, not API tasks. Retain the latest value
      // while waking; dispatch it before new analysis uses the old preference.
      wakeControls.set(message.type,message);
      if(!connected)connect();
      return true;
    }
    return post(message);
  }
  function wakeKey(entry,task){return entry.post.id+':'+task;}
  function afterWake(entry,task,action) {
    if(!workerSleeping&&!awaitingConfig)return false;
    if(!providerReady||needsPageRefresh)return false;
    const key=wakeKey(entry,task),identity=Core.apiPostIdentity(entry.post,task==='comments'?undefined:settings),path=pageRouteKey(),
      oauthIdentity=settings.provider==='oauth'?credentialIdentity:null;
    if(!wakeActions.has(key))wakeActions.set(key,()=>{
      if(entries.get(entry.article)!==entry||path!==pageRouteKey()||
          Core.apiPostIdentity(entry.post,task==='comments'?undefined:settings)!==identity||
          oauthIdentity!==null&&oauthIdentity!==credentialIdentity||
          !entry.article.isConnected||!eligibility(entry.article).eligible||document.hidden||collapsed)return;
      action();
    });
    refreshCard(entry);
    if(!connected)connect();
    return true;
  }
  function usableConnection(){return !pageSuspended&&!needsPageRefresh&&providerReady&&(connected||workerSleeping||awaitingConfig);}
  function configureDraft(){
    draftComposer?.configure({settings,ready:providerReady,connected,hasConfig,awaitingConfig,refreshRequired:needsPageRefresh,
      taskRevision,restoring:settings.provider==='oauth'&&['restoring','refreshing'].includes(oauthState.state)&&!providerReady,
      needsProvider:needsProvider(),provider:settings.provider,identity:JSON.stringify([settings.provider,credentialIdentity,Core.providerModel(settings),Core.providerEffort(settings),settings.buildTransport,settings.buildPort,settings.webSearch,settings.xSearch,settings.explanationMode])});
  }
  let buildErrorCode='';
  function needsProvider(){
    if(settings.provider==='oauth'){
      if(oauthState.connected&&oauthState.modelAvailable===false&&oauthState.catalogErrorCode)return catalogIssueKey(oauthState.catalogDiagnostics);
      if(oauthState.connected&&oauthState.modelAvailable===false)return 'oauth.modelUnavailable';
      if(oauthState.state==='restoring'||oauthState.state==='refreshing')return 'oauth.refreshing';
      if(['starting','authorizing','awaiting_authorization'].includes(oauthState.state))return 'oauth.authorizing';
      if(oauthState.state==='reauth_required')return 'oauth.reauthRequired';
      return oauthState.errorCode?errorKey(oauthState.errorCode):'oauth.needsLogin';
    }
    return settings.provider==='build'?(buildErrorCode.startsWith('BUILD_')?errorKey(buildErrorCode):'build.unknown'):'status.needsKey';
  }
  function catalogIssueKey(diagnostic={}) {
    const limit=Core.accountLimitReason?.(diagnostic)||(['quota','credits','spending','rate','limited'].includes(diagnostic.reason)?diagnostic.reason:'');
    return limit?'account.'+limit:({auth:'oauth.catalogAuth',access:'oauth.catalogAccess',server:'oauth.catalogServer',network:'oauth.catalogNetwork',timeout:'oauth.catalogTimeout',response:'oauth.catalogResponse'})[diagnostic.reason]||'oauth.catalogConnected';
  }
  function isUsageIssue(key) {return typeof key==='string'&&(key.startsWith('account.')||key.startsWith('oauth.catalog')||['oauth.usageError','error.apiUsage','status.rateLimited'].includes(key));}
  function renderUsageLinks(target,provider) {
    const links=[['account.viewUsage','https://grok.com/dashboard/usage'],...(provider==='api'?[['account.viewConsole','https://console.x.ai/']]:[])].map(([key,url])=>[t(key),url]);
    const signature=JSON.stringify(links);if(target.usageSignature===signature)return;target.usageSignature=signature;
    target.replaceChildren();
    for(const [label,url] of links){
      const link=node('a','',label);link.href=url;link.target='_blank';link.rel='noopener noreferrer';target.append(link);
    }
  }
  async function openSettings() {
    const message={type:'OPEN_SETTINGS',focus:settings.provider==='oauth'?'oauth':settings.provider==='build'?'build':'api-key'};
    // Settings can add or replace a Key. Restore the feed subscription so its
    // updated CONFIG can reach a tab that previously had no usable credential.
    if(workerSleeping)connect();
    try {
      const result=await chrome.runtime.sendMessage(message);
      if(result?.ok)return;
    }catch(error){if(invalidContext(error)){connectionLost(error);return;}}
    // Older workers only accept this action over their feed port.
    if(!post(message))connectionLost();
  }
  async function openHistory() {
    try { const result=await chrome.runtime.sendMessage({type:'OPEN_HISTORY'});if(result?.ok)return; }
    catch(error){if(invalidContext(error)){connectionLost(error);return;}}
    if(workerSleeping)connect();
    postControl({type:'OPEN_HISTORY'});
  }
  function refreshHeaderLanguage() {
    const direction=uiLanguage==='ar'?'rtl':'ltr';
    rail.setAttribute('lang',uiLanguage);rail.setAttribute('dir',direction);
    railHeader.setAttribute('lang',uiLanguage);railHeader.setAttribute('dir',direction);
    rail.setAttribute('aria-label',t('aria.rail'));railLanguage.setAttribute('aria-label',t('aria.outputLanguage'));
    const auto=Array.from(railLanguage.children).find(option=>option.value==='auto');if(auto)auto.textContent=t('lang.auto').split(' · ')[0];railLanguage.title=t(settings.language==='auto'?'lang.auto':'aria.outputLanguage');
    railOptions.setAttribute('aria-label',t('common.settings'));railOptions.title=t(needsPageRefresh?'status.refreshRequired':!providerReady?(settings.provider==='oauth'?'oauth.login':settings.provider==='build'?'popup.setupBuild':'common.enterKey'):'common.settings');
    railHistory.setAttribute('aria-label',t('common.history'));railHistory.title=t('common.history');
    railCollapse.setAttribute('aria-label',t('common.collapse'));railCollapse.title=t('tooltip.collapse');
    railExpand.setAttribute('aria-label',t('common.expand'));railExpand.title=t('tooltip.expand');
    railHeader.title=settings.provider==='oauth'?t('oauth.modeLabel',{count:settings.apiConcurrency}):settings.provider==='build'?t('popup.buildLabel',{transport:settings.buildTransport.toUpperCase()}):t('tooltip.apiMode',{count:settings.apiConcurrency});
  }
  function syncUILanguage() {
    const observed=UI.normalizeLanguage(document.documentElement.getAttribute('lang') || navigator.language || 'en');
    if(observed!==xUILanguage){xUILanguage=observed;post({type:'UI_LANGUAGE',language:xUILanguage});}
    const language=UI.resolveLanguage(settings.interfaceLanguage,xUILanguage);
    if(language===uiLanguage)return;
    uiLanguage=language;refreshHeaderLanguage();draftComposer?.refresh();
    for(const entry of allEntries()){refreshCard(entry);refreshComments(entry);}
  }
  function renderStatusText(entry,key,vars={}) {
    const target=entry.ui.status;
    if(key.startsWith('oauth.')){
      const button=node('button','status-settings',t('common.settings'));button.type='button';button.addEventListener('click',()=>openSettings());
      target.replaceChildren(document.createTextNode(t(key,{model:settings.oauthModel,...vars})+' '),button);return;
    }
    if(key==='status.refreshRequired') {
      const marker='\uFFFC',parts=t('status.refreshRequiredAction',{refresh:marker}).split(marker),button=node('button','status-settings',t('common.refreshPage'));
      button.type='button';button.addEventListener('click',()=>location.reload());
      target.replaceChildren(document.createTextNode(parts[0]),button,document.createTextNode(parts.slice(1).join(marker)));return;
    }
    if(key.startsWith('build.')){
      const button=node('button','status-settings',t('popup.setupBuild'));button.type='button';button.addEventListener('click',()=>openSettings());
      target.replaceChildren(document.createTextNode(t(key,vars)+' '),button);return;
    }
    if(key!=='status.needsKey'){target.replaceChildren(document.createTextNode(t(key,vars)));return;}
    // Keep the translated sentence intact while making its Settings word an
    // actual keyboard-accessible control. The marker never becomes page text.
    const marker='\uFFFC',template=t('status.needsKeyAction',{settings:marker});
    const parts=template.split(marker),button=node('button','status-settings',t('common.settings'));
    button.type='button';button.title=t('common.enterKey');
    button.addEventListener('click',()=>openSettings());
    target.replaceChildren(document.createTextNode(parts[0]),button,document.createTextNode(parts.slice(1).join(marker)));
  }
  function status(entry,key,vars={}) {entry.statusKey=key;entry.statusVars=vars;renderStatusText(entry,key,vars);syncLoading(entry);refreshVerificationFailure(entry);}
  function note(entry,key) {entry.noteKey=key;entry.ui.note.textContent=key?t(key):'';}
  const verificationFailureKeys={OUTPUT_LIMIT:'verification.outputLimit',INCOMPLETE:'verification.incomplete',CONNECTION:'verification.connection',TIMEOUT:'verification.timeout',LANGUAGE_MISMATCH:'verification.languageMismatch',RATE_LIMIT:'verification.rateLimit',ACCESS:'verification.access',SERVER:'verification.server',UNKNOWN:'verification.unknown'};
  function partialResultNote(result) {
    // Older cached responses may have retained an explanation after their
    // second stage failed. A current fact check is one response, with no
    // previous-answer narrative to show beneath its partial output.
    return result?.apiVerification==='only'?'':'note.preserved';
  }
  function readerResult(value) {
    const result=value&&typeof value==='object'?value:{};
    const output=Core.readerOutput(result.text,{final:true});
    const invalid=output.kind!=='content';
    return {invalid,result:invalid?{...result,text:'',sources:[],verificationStart:undefined,
      verificationStatus:'incomplete',verificationFailure:isCapacityFailure(undefined,result.verificationFailure)?result.verificationFailure:{stage:'verify',code:'INCOMPLETE'}}:{...result,text:output.text}};
  }
  function setVerificationFailure(entry,value,incomplete) {
    const valid=value?.stage==='verify'&&typeof value.code==='string'&&Object.hasOwn(verificationFailureKeys,value.code),code=valid?value.code:'UNKNOWN';
    const failure={stage:'verify',code};
    if(valid) {
      if(['max_output_tokens','content_filter'].includes(value.reason))failure.reason=value.reason;
      if(['API_INCOMPLETE','API_STREAM_INTERRUPTED','API_STREAM_ERROR','API_LANGUAGE_MISMATCH','API_CAPACITY','API_IMAGE_INPUT','RATE_LIMIT','API_ERROR','CANCELED','TIMEOUT'].includes(value.errorCode))failure.errorCode=value.errorCode;
      if(Number.isSafeInteger(value.httpStatus)&&value.httpStatus>=100&&value.httpStatus<=599)failure.httpStatus=value.httpStatus;
      const providerCode=Core.apiFailureProviderCode(value.providerCode);
      if(providerCode)failure.providerCode=providerCode;
    }
    entry.verificationFailure=incomplete?failure:null;
    refreshVerificationFailure(entry);
  }
  function refreshVerificationFailure(entry) {
    const failure=entry.verificationFailure;
    const limit=Core.accountLimitReason?.(failure);
    const failureKey=limit?'account.'+limit:failure?.errorCode==='API_IMAGE_INPUT'?'error.apiImageInput':isCapacityFailure(undefined,failure)?'error.apiCapacity':verificationFailureKeys[failure?.code];
    entry.ui.status.title=failure?t(failureKey):'';
    const requestDiagnostics=Core.sanitizedRequestDiagnostics(entry.requestDiagnostics),commentRequestDiagnostics=Core.sanitizedRequestDiagnostics(entry.commentRequestDiagnostics);
    if(failure||requestDiagnostics||commentRequestDiagnostics) {
      // Structured provider traces pass the same bounded sanitizer used by
      // the worker. No request body, credentials or arbitrary fields enter UI.
      const diagnostic={...failure,...(requestDiagnostics?{requestDiagnostics}:{}),...(commentRequestDiagnostics?{commentRequestDiagnostics}:{})};
      entry.ui.diagnosticText.textContent=(failure?t(failureKey)+'\n':'')+JSON.stringify(diagnostic,null,2);
      entry.ui.diagnostics.hidden=false;entry.verificationDiagnostics=true;
    } else if(entry.verificationDiagnostics) {
      entry.ui.diagnosticText.textContent='';entry.ui.diagnostics.hidden=true;entry.verificationDiagnostics=false;
    }
    const help=entry.ui.usageHelp;
    if(help){help.hidden=!(isUsageIssue(entry.statusKey)||entry.commentStatus==='error'&&isUsageIssue(entry.commentError)||limit);if(!help.hidden)renderUsageLinks(help,settings.provider);}
  }
  function syncLoading(entry) {
    const active=['queued','running'].includes(entry.status);
    const verifying=active&&['verification_queued','verify','verification'].includes(entry.phase);
    const loading=active&&!entry.latestText&&!verifying;
    entry.ui.status.classList.toggle('shimmer',loading||verifying);
    entry.ui.thinking.hidden=!loading;entry.ui.thinkingLabel.textContent=t('status.thinking');
    entry.ui.verificationThinking.hidden=!verifying||Boolean(entry.verificationStarted);
    entry.ui.verificationThinkingLabel.textContent=t('status.thinking');
    entry.ui.analysisDivider.hidden=!entry.answerSplit||!(verifying||entry.verificationRendered?.trim());
    entry.ui.box.setAttribute('aria-busy',String(active||entry.status==='retry-wait'));
  }
  function errorKey(code,failure) {
    if(code==='MODEL_UNSUPPORTED')return 'error.modelUnsupported';
    if(code==='MEDIA_INPUT_LIMIT')return 'error.mediaLimit';
    if(code==='API_IMAGE_INPUT')return 'error.apiImageInput';
    if(code==='BUILD_IMAGE_UNSUPPORTED')return 'build.imageUnsupported';
    if(code==='BUILD_IMAGE_UNAVAILABLE')return 'build.imageUnavailable';
    if(code==='BUILD_IMAGE_LIMIT')return 'build.imageLimit';
    if(['OAUTH_MODEL_UNAVAILABLE','OAUTH_CATALOG_UNAVAILABLE'].includes(code)&&oauthState.catalogErrorCode)return catalogIssueKey(oauthState.catalogDiagnostics);
    if(typeof code==='string'&&code.startsWith('OAUTH_'))return ({
      OAUTH_LOGIN_REQUIRED:'oauth.needsLogin',OAUTH_REAUTH_REQUIRED:'oauth.reauthRequired',OAUTH_ACCOUNT_CHANGED:'oauth.reauthRequired',OAUTH_REFRESH_UNCERTAIN:'oauth.reauthRequired',
      OAUTH_ACCESS_DENIED:'oauth.denied',OAUTH_DEVICE_EXPIRED:'oauth.expired',OAUTH_CANCELLED:'oauth.canceled',
      OAUTH_MODEL_UNAVAILABLE:'oauth.modelUnavailable',OAUTH_STORAGE_ERROR:'oauth.storageError',OAUTH_CATALOG_UNAVAILABLE:'oauth.catalogUnavailable',OAUTH_AUTH_UNAVAILABLE:'oauth.networkError'
    })[code]||'oauth.unavailable';
    if(isCapacityFailure(code,failure))return 'error.apiCapacity';
    if(code?.startsWith('BUILD_'))return ({BUILD_LOGIN_REQUIRED:'build.login',BUILD_CANCEL_UNCONFIRMED:'build.cancelUnconfirmed',BUILD_CONNECTION_REQUIRED:'build.codeRequired',BUILD_AUTH_FAILED:'build.codeInvalid',BUILD_UNAVAILABLE:'build.missing',BUILD_DISCONNECTED:'build.missing',BUILD_NATIVE_MISSING:'build.missing',BUILD_VERSION_UNSUPPORTED:'build.unsupported',BUILD_MODEL_UNSUPPORTED:'build.unsupported',BUILD_EFFORT_UNSUPPORTED:'build.unsupported'})[code]||'build.unavailable';
    const limit=Core.accountLimitReason?.(failure)||(code==='RATE_LIMIT'||failure?.code==='RATE_LIMIT'?'limited':'');
    if(limit)return 'account.'+limit;
    const http=failure?.httpStatus,provider=Core.apiFailureProviderCode(failure?.providerCode);
    if(code==='API_ERROR'){
      if(http===401||['invalid_api_key','authentication_error','unauthenticated'].includes(provider))return settings.provider==='oauth'?'oauth.reauthRequired':'error.apiKeyRejected';
      if(http===402||['insufficient_quota','insufficient_credits','spending_limit','usage_limit_exceeded'].includes(provider))return settings.provider==='oauth'?'oauth.usageError':'error.apiUsage';
      if(http===403||['permission_error','permission_denied','forbidden'].includes(provider))return settings.provider==='oauth'?'oauth.permissionError':'error.apiAccess';
      if(http===429||failure?.code==='RATE_LIMIT')return 'status.rateLimited';
      if(failure?.code==='CONNECTION')return 'error.apiConnection';
      if(http>=500||failure?.code==='SERVER')return 'error.apiServer';
      if(http>=400&&http<500||failure?.code==='ACCESS')return 'error.apiRequest';
      return 'error.apiFailed';
    }
    if(['API_STREAM_INTERRUPTED','API_STREAM_ERROR'].includes(code))return 'error.apiConnection';
    if(code==='TIMEOUT')return 'error.apiTimeout';
    if(code==='API_INCOMPLETE')return failure?.code==='OUTPUT_LIMIT'?'error.apiOutputLimit':'error.apiIncomplete';
    return ({RATE_LIMIT:'status.rateLimited',NEEDS_KEY:'status.needsKey',KEY_MIGRATION_REQUIRED:'status.needsKey',
      CANCELLED:'status.cancelled',RAIL_COLLAPSED:'status.disabled',URL_SEARCH_REQUIRED:'error.urlSearchRequired',API_LANGUAGE_MISMATCH:'error.outputLanguageMismatch'})[code]||'status.failed';
  }
  function requestSnapshot(entry,requestId,task='analysis') {
    return {requestId,task,entry,postSnapshot:entry.post,apiIdentity:Core.apiPostIdentity(entry.post,task==='comments'?undefined:settings),path:pageRouteKey(),provider:settings.provider,
      language:settings.language,apiModel:settings.provider==='oauth'?settings.oauthModel:settings.provider==='build'?settings.buildModel:settings.apiModel,
      verifyPrompt:settings.verifyPrompt,commentsPrompt:settings.commentsPrompt};
  }
  function savedAnswerIdentity(entry) {
    return JSON.stringify([Core.apiPostIdentity(entry.post,settings),settings.provider,credentialIdentity,taskRevision,
      Core.providerModel(settings),Core.providerEffort(settings),settings.language,settings.webSearch,settings.xSearch,
      Core.explanationMode(settings),settings.verifyPrompt]);
  }
  function forgetCacheLookup(entry,retry=false) {
    const lookup=cacheLookups.get(entry.cacheLookupId);
    if(lookup){
      lookup.entries.delete(entry);
      if(!lookup.entries.size){clearTimeout(lookup.timer);cacheLookups.delete(lookup.requestId);}
    }
    entry.cacheLookupId=undefined;
    if(retry){entry.cacheLookupKey=undefined;entry.cacheLookupDeferred=false;}
  }
  function restoreSavedAnswer(entry) {
    if(entry.status!=='new'||entry.post.isPromoted||!nativeEntryCurrent(entry))return false;
    const active=activePostRequest(entry);
    if(active){sharePostRequest(active,entry);return false;}
    const key=savedAnswerIdentity(entry);
    if(entry.cacheLookupDeferred)return true;
    if(entry.cacheLookupKey===key)return Boolean(entry.cacheLookupId);
    if(!hasConfig||!connected||awaitingConfig){
      if(workerSleeping&&!needsPageRefresh)connect();
      return true;
    }
    forgetCacheLookup(entry);
    entry.cacheLookupKey=key;
    const pending=[...cacheLookups.values()].find(value=>value.lookupKey===key&&value.path===pageRouteKey());
    if(pending){entry.cacheLookupId=pending.requestId;pending.entries.add(entry);return true;}
    const requestId=crypto.randomUUID(),lookup={...requestSnapshot(entry,requestId),lookupKey:key,entries:new Set([entry])};
    entry.cacheLookupId=requestId;cacheLookups.set(requestId,lookup);
    // A lost cache reply must never freeze automatic mode. Timeout is only a
    // miss; whether a new request is permitted remains the trigger policy's job.
    lookup.timer=setTimeout(()=>{
      if(cacheLookups.get(requestId)!==lookup)return;
      cacheLookups.delete(requestId);
      for(const item of lookup.entries)if(item.cacheLookupId===requestId)item.cacheLookupId=undefined;
      tick();
    },5000);
    if(!post({type:'LOOKUP_CACHED_POST',requestId,post:entry.post}))forgetCacheLookup(entry,true);
    return Boolean(entry.cacheLookupId);
  }
  function receiveSavedAnswer(message) {
    const lookup=cacheLookups.get(message.requestId);if(!lookup)return;
    clearTimeout(lookup.timer);cacheLookups.delete(message.requestId);
    for(const entry of lookup.entries){
      if(entry.cacheLookupId!==message.requestId)continue;
      entry.cacheLookupId=undefined;
      const current=entry.status==='new'&&entries.get(entry.article)===entry&&entry.article.isConnected&&nativeEntryCurrent(entry)&&
        lookup.path===pageRouteKey()&&savedAnswerIdentity(entry)===lookup.lookupKey;
      if(!current)continue;
      const active=activePostRequest(entry);
      if(active){sharePostRequest(active,entry);continue;}
      if(message.type==='CACHE_MISS'){entry.cacheLookupDeferred=message.deferred===true;continue;}
      if(document.hidden||collapsed||syncXModalVisibility()||!eligibility(entry.article).eligible){entry.cacheLookupKey=undefined;continue;}
      applyAnalysisResult(entry,{...lookup,entry},message);
      refreshCard(entry);
    }
    scheduleLayout();tick();
  }
  function isAccountLimit(failure) {return settings.provider==='api'&&(failure?.httpStatus===402||['spending_limit','insufficient_credits','insufficient_quota','usage_limit_exceeded'].includes(Core.apiFailureProviderCode(failure?.providerCode)));}
  function isCapacityFailure(code,failure) {return code==='API_CAPACITY'||failure?.errorCode==='API_CAPACITY';}
  function retryPhase(entry,task,phase,message={}) {
    const key=task==='comments'?'commentRetry':'analysisRetry';
    const attempt=message.retryAttempt??message.retryAttempts;
    const max=Core.AUTO_RETRY_LIMIT;
    entry[key]=Number.isInteger(attempt)&&attempt>0&&attempt<=max&&
      (phase!=='exhausted'||attempt===max)&&!['CANCELLED','CANCELED'].includes(message.code)?{phase,attempt,max}:null;
    refreshRetries(entry);
  }
  function clearRetries(entry) {entry.analysisRetry=null;entry.commentRetry=null;entry.keepRetryAnswer=false;refreshRetries(entry);}
  function refreshRetries(entry) {
    if(!entry.ui)return;
    for(const [state,label] of [[entry.analysisRetry,entry.ui.retryStatus],[entry.commentRetry,entry.ui.commentRetryStatus]]){
      label.hidden=!state;
      if(state)label.textContent=(state.phase==='queued'?t('status.queued')+' · ':'')+
        t(state.phase==='waiting'?'retry.waiting':state.phase==='exhausted'?'retry.exhausted':'retry.running',
          {seconds:Core.AUTO_RETRY_DELAY_MS/1000,attempt:state.attempt,max:state.max});
      else label.textContent='';
    }
  }
  function setCollapsed(value,persist=false) {
    collapsed=Boolean(value);
    if(collapsed)clearHoverChecks();
    if(collapsed) {
      cancelDwellTimer();
      queue.clear();
      for(const entry of allEntries()){entry.pending=false;entry.since=0;}
      for(const [id,request] of requests)if(request.task==='comments'?['queued','retry-wait'].includes(request.entry.commentStatus):['queued','retry-wait'].includes(request.entry.status)) {
        if(explicitRequest(request))continue;
        post({type:'CANCEL',requestId:id});requests.delete(id);
        if(request.task==='comments'){request.entry.commentRetry=null;request.entry.commentStatus='error';request.entry.commentError='status.disabled';refreshComments(request.entry);}
        else {request.entry.analysisRetry=null;request.entry.status='new';refreshCard(request.entry);}
      }
    }
    if(persist)postControl({type:'SET_RAIL_COLLAPSED',collapsed});
    scheduleLayout();if(!collapsed)tick();
  }
  function connect() {
    if(pageSuspended||needsPageRefresh||connected)return;
    clearTimeout(reconnectTimer);reconnectTimer=undefined;
    try {
      const nextPort=chrome.runtime.connect({name:'GROKFIRST_FEED'});port=nextPort;connected=true;workerSleeping=false;awaitingConfig=true;configureDraft();
      nextPort.onMessage.addListener(message=>{if(port===nextPort)handleMessage(message);});
      nextPort.onDisconnect.addListener(()=>{
        // Chrome exposes expected lifecycle disconnects through lastError.
        // Read it synchronously even for a stale port to avoid Unchecked logs.
        void chrome.runtime.lastError;
        if(port===nextPort)connectionLost(undefined,nextPort);
      });
      handshakeTimer=setTimeout(()=>{if(port===nextPort&&awaitingConfig)connectionLost(new Error('Background configuration timed out'),nextPort);},8000);
      post({type:'UI_LANGUAGE',language:xUILanguage});
    } catch(error){connectionLost(error);}
  }
  function handleMessage(message) {
    if(message.type==='TRIGGER_GUIDE_STATE') {
      if(message.completed===true){triggerGuideCompleted=true;if(message.persisted!==false)triggerGuideCompletionPending=false;hideTriggerGuide();}
      return;
    }
    if(message.type==='HISTORY_CONFIG') {configureHistory(message.enabled,message.epoch);return;}
    if(message.type==='HISTORY_ACK') {
      const batch=historyPending.get(message.batchId);if(!batch)return;
      historyPending.delete(message.batchId);
      if(batch.epoch!==historyEpoch||message.epoch!==historyEpoch)return;
      if(message.ok!==true){for(const id of batch.ids)historySeen.delete(id);historyRetryAt=Date.now()+5000;}
      return;
    }
    if(message.type==='RAIL_VISIBILITY'){setCollapsed(message.collapsed);return;}
    if(message.type==='CONFIG') {
      hasConfig=true;awaitingConfig=true;workerSleeping=false;reconnectFailures=0;
      if(message.triggerGuideCompleted===true){triggerGuideCompleted=true;if(message.triggerGuidePersisted!==false)triggerGuideCompletionPending=false;hideTriggerGuide();}
      clearTimeout(handshakeTimer);handshakeTimer=undefined;
      const nextSettings=Core.normalizeSettings(message.settings),previousOptions={...settings},nextOptions={...nextSettings};
      // Editing prompts affects new requests. Interface language only relabels
      // controls; accepted jobs and visible answers retain their task snapshot.
      // An archived explanation draft can survive upgrades, but never changes
      // current fact-check jobs or their visible results.
      for(const field of ['explainPrompt','verifyPrompt','draftPrompt','postDraftPrompt','replyDraftPrompt','commentsPrompt','interfaceLanguage','dwellMs','analysisDefaultsVersion','oauthRemember','enabled','triggerMode','customTriggers']){delete previousOptions[field];delete nextOptions[field];}
      // A waking worker can report OAuth restoration before decrypting the
      // saved identity. Unknown is not a new account: keep retained results
      // terminal until an authoritative identity arrives, with calls blocked.
      const pendingOAuthConnection=nextSettings.provider==='oauth'&&settings.provider==='oauth'&&
        ['restoring','refreshing'].includes(message.oauthStatus?.state)&&!message.oauthStatus?.errorCode&&
        (!message.credentialIdentity||message.credentialIdentity===credentialIdentity);
      const pendingOAuthIdentity=pendingOAuthConnection&&!message.credentialIdentity;
      const nextCredentialIdentity=pendingOAuthIdentity?credentialIdentity:message.credentialIdentity||'';
      const accountChanged=credentialIdentity!==nextCredentialIdentity;
      const allChanged=accountChanged||JSON.stringify(previousOptions)!==JSON.stringify(nextOptions);
      const presentationOrPromptsOnlyChanged=!allChanged&&JSON.stringify(settings)!==JSON.stringify(nextSettings);
      const identity=value=>JSON.stringify([value.provider,value.apiModel,value.apiReasoningEffort,value.oauthModel,value.oauthReasoningEffort,value.buildModel,value.buildReasoningEffort,value.buildTransport,value.buildPort,value.language,value.webSearch,value.xSearch,value.apiVerification,value.explanationMode]);
      const previous=identity(settings),dwellChanged=settings.dwellMs!==nextSettings.dwellMs;
      const triggersChanged=JSON.stringify([settings.triggerMode,settings.customTriggers,settings.enabled])!==JSON.stringify([nextSettings.triggerMode,nextSettings.customTriggers,nextSettings.enabled]);
      const wasReady=providerReady;
      settings=nextSettings;
      for(const entry of allEntries())entry.triggerSuppressed=false;
      credentialIdentity=nextCredentialIdentity;oauthState=message.oauthStatus||{};
      taskRevision=Number.isSafeInteger(message.taskRevision)?message.taskRevision:undefined;
      for(const entry of allEntries())if(allChanged||presentationOrPromptsOnlyChanged||entry.cacheLookupDeferred)forgetCacheLookup(entry,true);
      if(dwellChanged)resetDwellWaits();
      if(triggersChanged){clearHoverChecks();reconcileTriggerPolicy();}
      configureHistory(message.historyEnabled,message.historyEpoch);
      providerReady=Boolean(message.ready)&&!pendingOAuthIdentity;used=message.used || 0;
      buildErrorCode=typeof message.buildStatus?.errorCode==='string'?message.buildStatus.errorCode:'';
      syncUILanguage();
      for(const entry of allEntries())if(entry.connectionStatus){
        if(entry.status==='done'&&entry.connectionStatus.key)status(entry,entry.connectionStatus.key,entry.connectionStatus.vars);
        delete entry.connectionStatus;
      }
      if(!Core.LANGUAGES.some(item=>item.value===settings.language)&&!Array.from(railLanguage.children).some(item=>item.value===settings.language)){const option=node('option','',settings.language);option.value=settings.language;railLanguage.append(option);}
      railLanguage.value=settings.language;railLanguage.disabled=false;
      refreshHeaderLanguage();
      const changed=accountChanged||previous!==identity(settings);
      // Per-answer failures never freeze other posts, including legacy
      // worker pause flags restored from an older browser session.
      if(!presentationOrPromptsOnlyChanged)queue.clear();
      if(allChanged || (wasReady&&!providerReady&&!pendingOAuthConnection)) {
        resetDwellWaits();
        // Security and task-configuration changes cancel every old task.
        // Repeated paused snapshots must not cancel explicit draft checks;
        // actual setting changes are tracked by the worker's taskRevision.
        if(changed||accountChanged||wasReady&&!providerReady)post({type:'CANCEL_ALL'});
        else for(const requestId of requests.keys())post({type:'CANCEL',requestId});
        requests.clear();
        for(const entry of allEntries()) {
          clearRetries(entry);
          if(changed||['queued','running','retry-wait'].includes(entry.status)){entry.status='new';entry.pending=false;entry.since=0;entry.result=null;entry.analysisUsage=null;entry.requestDiagnostics=undefined;setVerificationFailure(entry,null,false);renderAnswer(entry,'',true);renderSources(entry,[]);note(entry,'');entry.ui.retry.hidden=true;}
          if(changed||['queued','running','retry-wait'].includes(entry.commentStatus)){entry.commentStatus='idle';entry.comments=[];entry.commentUsage=null;entry.commentRequestDiagnostics=undefined;refreshComments(entry);}
        }
      }
      if(typeof message.collapsed==='boolean')setCollapsed(message.collapsed);
      awaitingConfig=false;
      if(triggerGuideCompletionPending)post({type:'COMPLETE_TRIGGER_GUIDE'});
      for(const [type,control] of wakeControls){
        wakeControls.delete(type);
        if(type==='SET_LANGUAGE'&&control.language===settings.language)continue;
        if(type==='SET_LANGUAGE')awaitingConfig=true;
        if(!post(control))return;
      }
      for(const entry of allEntries()){refreshCard(entry);syncPostControl(entry);}
      scheduleLayout();configureDraft();
      // SET_LANGUAGE is acknowledged by a new CONFIG. Wait for that snapshot
      // so a waking feed cannot bill for an obsolete answer language.
      if(awaitingConfig){railLanguage.disabled=true;handshakeTimer=setTimeout(()=>connectionLost(new Error('Language configuration timed out')),8000);return;}
      if(providerReady){
        const actions=[...wakeActions.values()];wakeActions.clear();
        for(const action of actions){if(!connected||awaitingConfig)break;action();}
      }else if(!pendingOAuthConnection)wakeActions.clear();
      for(const entry of allEntries())refreshCard(entry);
      scheduleScan();return;
    }
    if(message.type==='FATAL'){
      providerReady=false;queue.clear();requests.clear();
      draftComposer?.connectionLost('status.failed');configureDraft();
      for(const entry of allEntries()){
        clearRetries(entry);entry.status='error';status(entry,'status.failed');entry.ui.retry.hidden=false;
        if(['queued','running','retry-wait'].includes(entry.commentStatus)){entry.commentStatus='error';entry.commentError='status.failed';refreshComments(entry);}
        refreshCard(entry);
      }
      scheduleLayout();return;
    }
    if(draftComposer?.handleMessage(message)){scheduleLayout();return;}
    if(message.type==='CACHE_MISS'||message.type==='RESULT'&&message.cacheLookup===true){receiveSavedAnswer(message);return;}
    const request=requests.get(message.requestId);
    if(!request) return;
    const {entry}=request;
    const unchanged=Core.apiPostIdentity(entry.post,request.task==='comments'?undefined:settings)===request.apiIdentity;
    if(!unchanged || request.path!==lastPath || request.path!==pageRouteKey()&&!hasBlockingXModal()){finishRequest(message);return;}
    // A virtual cell can change identity before the mutation scan runs. Keep
    // its already-paid old task alive, but never paint it on the recycled row.
    if(entries.get(entry.article)===entry&&!nativeEntryCurrent(entry))entry.card.hidden=true;
    if(message.type==='ERROR'&&['TRIGGER_DISABLED','PAUSED'].includes(message.code)&&!request.started&&!explicitRequest(request)){
      requests.delete(message.requestId);entry.status='new';entry.pending=false;entry.since=0;entry.triggerSuppressed=true;entry.analysisUsage=null;
      refreshCard(entry);syncSharedPost(request);scheduleLayout();return;
    }
    if(request.railCancellation&&['ERROR','COMMENT_ERROR'].includes(message.type)&&message.code==='CANCELLED') {
      // The worker confirms that this job never started. A delayed START or
      // RESULT, on the other hand, still belongs to the paid request we retain.
      requests.delete(message.requestId);
      if(request.task==='comments')entry.commentRetry=null;else entry.analysisRetry=null;
      if(request.task==='comments'){entry.commentStatus='error';entry.commentError='status.cancelled';entry.commentUsage=null;refreshComments(entry);}
      else {entry.status='new';entry.pending=false;entry.analysisUsage=null;refreshCard(entry);}
      syncSharedPost(request);scheduleLayout();tick();return;
    }
    // Monotonic across retry waits and re-queuing: this logical task has begun,
    // even if a later QUEUED snapshot no longer looks like running work.
    if(['START','UPDATE','RETRY_WAIT','COMMENT_START','COMMENT_RETRY_WAIT'].includes(message.type))request.started=true;
    if(request.task==='comments') {
      if(message.type==='COMMENT_QUEUED'){entry.commentStatus='queued';retryPhase(entry,'comments','queued',message);}
      if(message.type==='COMMENT_START'){request.railCancellation=false;entry.commentStatus='running';retryPhase(entry,'comments','running',message);}
      if(message.type==='COMMENT_RESULT'){
        entry.commentRetry=null;
        captureUsage(entry,'comments',message,request,Boolean(message.cached),true);
        const values=message.comments;
        if(Array.isArray(values)&&values.length===3&&values.every(text=>typeof text==='string'&&text.trim()&&Array.from(text).length<=280)&&new Set(values).size===3){entry.comments=values;entry.commentStatus='done';}
        else {entry.commentStatus='error';entry.commentError='status.failed';}
      }
      if(['COMMENT_ERROR','COMMENT_RETRY_WAIT'].includes(message.type)){captureUsage(entry,'comments',message,request,false);entry.commentStatus=message.type==='COMMENT_RETRY_WAIT'?'retry-wait':'error';entry.commentError=errorKey(message.code,message.verificationFailure);entry.commentRequestDiagnostics=Core.sanitizedRequestDiagnostics(message.requestDiagnostics);retryPhase(entry,'comments',message.type==='COMMENT_RETRY_WAIT'?'waiting':'exhausted',message);}
      refreshComments(entry);refreshVerificationFailure(entry);
      if(message.type==='COMMENT_RESULT'&&entry.commentStatus==='done'&&entry.ui.box.scrollTo) {
        const end=Math.max(entry.ui.comments.offsetTop+entry.ui.comments.offsetHeight,entry.ui.tokenUsage.offsetTop+entry.ui.tokenUsage.offsetHeight);
        const top=Math.max(0,end-entry.ui.box.clientHeight+16);
        entry.ui.box.scrollTo({top,behavior:globalThis.matchMedia?.('(prefers-reduced-motion:reduce)').matches?'instant':'smooth'});
      }
      finishRequest(message);scheduleLayout();if(message.type==='COMMENT_RESULT')tick();return;
    }
    if(message.type==='QUEUED'){entry.status='queued';if(message.retryAttempt)retryPhase(entry,'analysis','queued',message);else if(entry.analysisRetry)entry.analysisRetry.phase='queued';status(entry,'status.queued');}
    if(message.type==='START'){request.railCancellation=false;request.scrollCancellation=false;entry.since=0;entry.status='running';used=Math.max(used,message.used||0);status(entry,'status.verifying');retryPhase(entry,'analysis','running',message);}
    if(message.type==='UPDATE'){
      request.railCancellation=false;request.scrollCancellation=false;entry.since=0;
      captureUsage(entry,'analysis',message,request,false);
      entry.status='running';
      // Progress without a text snapshot leaves accepted prose intact. An
      // explicit empty snapshot retracts obsolete text, including a tool-only
      // fragment that an older worker may have exposed before classification.
      const suppliedText=typeof message.text==='string';
      const readerText=suppliedText?Core.readerOutput(message.text).text:undefined;
      const verifying=['verification_queued','verify','verification'].includes(message.phase);
      if(verifying&&!['verification_queued','verify','verification'].includes(entry.phase)) {
        entry.verificationBase=entry.latestText||'';entry.verificationStarted=false;entry.verificationStart=undefined;
      }
      if(message.phase==='verification_queued'&&suppliedText)entry.verificationBase=readerText;
      if(validVerificationBoundary(readerText,message.verificationStart)) {
        entry.verificationStart=message.verificationStart;
        entry.verificationBase=readerText.slice(0,message.verificationStart-2);
      }
      if(verifying&&message.phase!=='verification_queued'&&suppliedText) {
        // API progress identifies the actual check text separately from the
        // preserved explanation.
        const checkText=typeof message.verificationText==='string'?Core.readerOutput(message.verificationText).text:
          readerText.startsWith(entry.verificationBase||'')?
            readerText.slice((entry.verificationBase||'').length):readerText;
        entry.verificationStarted=Boolean(readerText.trim()&&checkText.trim());
      }
      entry.phase=request.phase=message.phase;
      const phases={starting:'status.verifying',explain:'status.explaining',verification_queued:'status.verificationQueued',verify:'status.verifying',inline:'status.inline'};
      status(entry,phases[message.phase]||'status.verifying');
      if(suppliedText&&!(entry.keepRetryAnswer&&!readerText.trim())){renderAnswer(entry,readerText);if(readerText.trim())entry.keepRetryAnswer=false;}
      else if(verifying&&entry.latestText)renderAnswer(entry,entry.latestText);
      if(message.sources)renderSources(entry,message.sources);
      if(message.warning)note(entry,['explain','verification_queued'].includes(message.phase)?'note.checkIncomplete':'note.possibleErrors');
    }
    if(message.type==='RESULT') {
      applyAnalysisResult(entry,request,message);
      finishRequest(message);
    }
    if(['ERROR','RETRY_WAIT'].includes(message.type)) {
      const retryWaiting=message.type==='RETRY_WAIT';
      const retained=message.partialResult?readerResult(message.partialResult):null;
      const partialResult=retained?.result;
      captureUsage(entry,'analysis',{...partialResult,...message},request,false);
      const partialVerification=partialResult&&(['incomplete','failed'].includes(partialResult.verificationStatus)||partialResult.verificationFailure);
      const failure=message.verificationFailure||partialResult?.verificationFailure;
      entry.requestDiagnostics=Core.sanitizedRequestDiagnostics(message.requestDiagnostics||partialResult?.requestDiagnostics);
      setVerificationFailure(entry,failure,Boolean(failure||partialVerification));
      const limit=Core.accountLimitReason?.(entry.verificationFailure);
      entry.status=retryWaiting?'retry-wait':'error';entry.phase='';entry.errorCode=message.code;status(entry,limit?'account.'+limit:isCapacityFailure(message.code,entry.verificationFailure)?'error.apiCapacity':partialVerification?'status.incomplete':errorKey(message.code,entry.verificationFailure));note(entry,'');entry.ui.retry.hidden=retryWaiting;
      if(['API_LANGUAGE_MISMATCH','BUILD_LANGUAGE_MISMATCH'].includes(message.code)){entry.cached=false;entry.result=null;renderAnswer(entry,'',true);renderSources(entry,[]);}
      if(partialResult){entry.verificationStart=partialResult.verificationStart;renderAnswer(entry,partialResult.text,true);renderSources(entry,partialResult.sources||[]);note(entry,retained.invalid?'':partialResultNote(partialResult));}
      entry.keepRetryAnswer=retryWaiting&&Boolean(entry.latestText?.trim());
      retryPhase(entry,'analysis',retryWaiting?'waiting':'exhausted',message);
      if(!entry.verificationFailure&&!entry.requestDiagnostics&&!entry.commentRequestDiagnostics) {
        entry.ui.diagnostics.hidden=!message.diagnostics&&!message.error;
        entry.ui.diagnosticText.textContent=JSON.stringify({code:message.code,error:message.error,...message.diagnostics,...(message.usage?{usage:message.usage}:{})},null,2).slice(0,4000);
      }
      if(['NEEDS_KEY','KEY_MIGRATION_REQUIRED','BUILD_CONNECTION_REQUIRED','BUILD_CANCEL_UNCONFIRMED','BUILD_NATIVE_MISSING','BUILD_PERMISSION_REQUIRED','BUILD_LOGIN_REQUIRED','BUILD_VERSION_UNSUPPORTED','BUILD_CONFIG_UNSUPPORTED','BUILD_TOOL_POLICY'].includes(message.code)){
        providerReady=false;queue.clear();
        for(const pending of allEntries())refreshCard(pending);
      }
      if(isAccountLimit(entry.verificationFailure))note(entry,'note.accountLimit');
      finishRequest(message);
    }
    refreshCard(entry);if(request.task==='analysis')syncSharedPost(request);scheduleLayout();
    if(['RESULT','ERROR'].includes(message.type))tick();
  }
  // API launch spacing belongs to the shared background scheduler; this page
  // submits all visible work without waiting for earlier answers to finish.
  function applyAnalysisResult(entry,request,message) {
    entry.analysisRetry=null;entry.keepRetryAnswer=false;
    const {result,invalid}=readerResult(message.result);
    captureUsage(entry,'analysis',result,request,Boolean(message.cached),true);
    entry.status=invalid?'error':'done';entry.result=result;entry.verificationStart=result.verificationStart;
    if(invalid)entry.errorCode='API_INCOMPLETE';
    renderAnswer(entry,result.text,true);renderSources(entry,result.sources||[]);
    const incomplete=['incomplete','failed'].includes(result.verificationStatus);
    if(incomplete)retryPhase(entry,'analysis','exhausted',message);
    entry.requestDiagnostics=Core.sanitizedRequestDiagnostics(result.requestDiagnostics||message.requestDiagnostics);
    setVerificationFailure(entry,result.verificationFailure,incomplete);
    const limit=Core.accountLimitReason?.(entry.verificationFailure);
    const sourceKey=limit?'account.'+limit:isCapacityFailure(undefined,entry.verificationFailure)?'error.apiCapacity':incomplete?'status.incomplete':result.searched?'status.searched':'status.unverified';
    entry.cached=!invalid&&Boolean(message.cached);status(entry,sourceKey);
    note(entry,invalid?'':incomplete?partialResultNote(result):'note.possibleErrors');entry.ui.retry.hidden=false;
    if(isAccountLimit(entry.verificationFailure))note(entry,'note.accountLimit');
  }
  function finishRequest(message) { if(!['RESULT','ERROR','COMMENT_RESULT','COMMENT_ERROR'].includes(message.type))return;requests.delete(message.requestId);pruneDetachedEntries(); }
  function affectsDisplayedPostBody(target) {
    if(DOM?.bodyNodes&&target?.nodeType) {
      const element=target.nodeType===1?target:target.parentElement;
      if(element) {
        const article=element.closest?.('article');
        if(article&&modernPost(article))return DOM.bodyNodes(article).some(body=>DOM.owns(body,article)&&(body===element||body.contains(element)||element.contains(body)));
        if(postArticles(element).some(modernPost))return true;
      }
    }
    // X can keep both bodies mounted and switch visibility through their own
    // or ancestor attributes. Media and metric styling do not change the body.
    const ownBody=body=>{
      const article=body?.closest?.('article[data-testid="tweet"]');
      if(!article)return false;
      for(let cursor=body.parentElement;cursor&&cursor!==article;cursor=cursor.parentElement) {
        const testId=cursor.getAttribute?.('data-testid')||'',tag=String(cursor.tagName||'').toLowerCase();
        if(tag==='article'||/^(?:quoteTweet|quotedTweet|quoted-post|card\.wrapper)$/i.test(testId)||
            (tag!=='a'&&cursor.getAttribute?.('role')==='link'))return false;
      }
      return true;
    };
    const containingBody=target?.closest?.('[data-testid="tweetText"]');
    if(containingBody&&ownBody(containingBody))return true;
    return Array.from(target?.querySelectorAll?.('[data-testid="tweetText"]')||[]).some(ownBody);
  }
  function scheduleScan(){if(scanTimer)return;scanTimer=setTimeout(()=>{scanTimer=null;scan();},0);}
  function nativePostMediaTarget(target) {
    const tag=String(target?.tagName||'').toLowerCase();
    if(!['img','video','source'].includes(tag)||target.closest?.('superx-draft-action, superx-draft-panel, superx-post-check, grok-first-overlay, [data-testid="GrokDrawer"], [data-testid="grokDrawer"]'))return false;
    if(!postArticles().some(article=>article.contains(target)))return false;
    if(tag==='video')return true;
    if(tag==='source'){
      const container=target.closest?.('video, picture');
      if(String(container?.tagName||'').toLowerCase()==='video')return true;
      target=container?.querySelector('img');if(!target)return false;
    }
    // Profile avatars, icons and third-party widgets are not fact-check media.
    // Load events for those must not rescan an otherwise unchanged timeline.
    try {
      const url=new URL(target.currentSrc||target.getAttribute?.('src')||'',location.href);
      return url.protocol==='https:'&&!url.username&&!url.password&&url.hostname.toLowerCase()==='pbs.twimg.com'&&
        /^\/(?:media|(?:ext_tw_|amplify_|tweet_)?video_thumb)\//.test(url.pathname);
    }catch{return false;}
  }
  function postMediaSnapshot(article) {
    const result=[];
    for(const media of article.querySelectorAll('img, video')){
      if(media.closest?.('form, [contenteditable="true"], [data-media-upload-dropzone], superx-draft-panel, superx-draft-action'))continue;
      const raw=media.tagName==='VIDEO'?media.poster||media.getAttribute('poster'):media.currentSrc||media.getAttribute('src');
      let url;try{url=new URL(raw||'',location.href);}catch{continue;}
      if(url.protocol!=='https:'||url.hostname.toLowerCase()!=='pbs.twimg.com'||!/^\/(?:media|(?:ext_tw_|amplify_|tweet_)?video_thumb)\//.test(url.pathname))continue;
      let shown=true;
      for(let node=media;node;node=node.parentElement){
        const css=getComputedStyle(node);
        if(node.hidden||node.hasAttribute('hidden')||node.hasAttribute('inert')||node.getAttribute('aria-hidden')==='true'||css.display==='none'||['hidden','collapse'].includes(css.visibility)||css.contentVisibility==='hidden'||Number.parseFloat(css.opacity)===0){shown=false;break;}
        if(node===article)break;
      }
      result.push([url.href,shown]);
    }
    return JSON.stringify(result);
  }
  function affectsDisplayedPostMedia(target) {
    if(!target?.contains)return false;
    if(!target.matches?.('img, video, source, picture')&&!target.querySelector?.('img, video'))return false;
    for(const entry of entries.values()){
      if(!entry.article.contains(target)&&!target.contains(entry.article))continue;
      if(postMediaSnapshot(entry.article)!==entry.mediaSnapshot)return true;
    }
    return false;
  }
  function refreshRequestPost(entry) {
    if(!postArticles().includes(entry.article)){scheduleScan();return false;}
    const latest=Core.extractPost(entry.article);
    if(!latest||String(latest.id)!==String(entry.post.id)||latest.isPromoted){scheduleScan();return false;}
    // A deliberate new action reads the current DOM even when its mutation
    // callback has not run. Existing accepted requests retain their snapshot.
    if(entry.post.text!==latest.text||entry.post.language!==latest.language)historySeen.delete(latest.id);
    entry.post=latest;
    return true;
  }
  function supportedPage(){return !/^\/(?:messages|i\/(?:chat|grok|flow|premium|settings))\b/.test(location.pathname);}
  function hasBlockingXModal() {
    // X can change its SPA route before its portal mounts, or retain the old
    // dialog while navigating back. Either signal keeps the feed rail out.
    if(/^\/(?:i\/)?compose\/(?:post|tweet)(?:\/|$)/i.test(location.pathname)||/\/status\/\d+\/(?:photo|video)\/\d+(?:\/|$)/i.test(location.pathname))return true;
    const fullscreen=document.fullscreenElement||document.webkitFullscreenElement;
    if(fullscreen&&fullscreen!==overlay&&!overlay.contains(fullscreen))return true;
    const rendered=element=>{
      if(!element.isConnected||element===overlay||overlay.contains(element))return false;
      for(let node=element;node;node=node.parentElement){
        const local=node!==document.body&&node!==document.documentElement;
        if(node.hidden||local&&(node.getAttribute('aria-hidden')==='true'||node.hasAttribute('inert')))return false;
        const style=getComputedStyle(node);
        if(style.display==='none'||['hidden','collapse'].includes(style.visibility)||style.contentVisibility==='hidden'||Number.parseFloat(style.opacity)===0)return false;
      }
      const rect=element.getBoundingClientRect();
      if(rect.width>0&&rect.height>0&&rect.right>0&&rect.bottom>0&&rect.left<innerWidth&&rect.top<innerHeight)return true;
      // Semantic portal wrappers may use display:contents and own no box.
      return getComputedStyle(element).display==='contents'&&Array.from(element.children).some(rendered);
    };
    return Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [data-testid="sheetDialog"], [data-testid="swipe-to-dismiss"]')).some(rendered);
  }
  function syncXModalVisibility() {
    const blocked=hasBlockingXModal();
    if(blocked!==xModalBlocked){
      xModalBlocked=blocked;
      // Hide the host immediately, before the next layout frame, so none of
      // its pointer-enabled children can cover a newly opened X dialog.
      if(blocked){clearHoverChecks();overlay.hidden=true;pauseUnseenRailQueue();}
      scheduleLayout();
    }
    return blocked;
  }
  function scheduleLayout(){if(layoutFrame!==null)return;layoutFrame=requestAnimationFrame(()=>{layoutFrame=null;positionCards();});}
  function opaqueColor(value) {
    if(typeof value!=='string')return null;
    const parts=value.match(/^rgba?\(([^)]+)\)$/i)?.[1]?.replace(/\//g,' ').split(/[,\s]+/).filter(Boolean).map(Number);
    return parts&&parts.length>=3&&parts.every(Number.isFinite)&&(parts.length<4||parts[3]>=0.99)?{value,rgb:parts.slice(0,3)}:null;
  }
  function nativeRuleColor(value) {
    if(typeof value!=='string')return null;
    const parts=value.match(/^rgba?\(([^)]+)\)$/i)?.[1]?.replace(/\//g,' ').split(/[,\s]+/).filter(Boolean).map(Number);
    return parts&&parts.length>=3&&parts.every(Number.isFinite)&&(parts.length<4||parts[3]>0)?value:null;
  }
  function syncTheme(primary) {
    if(!themeDirty&&themePrimary===primary)return;
    themeDirty=false;themePrimary=primary;
    const computed=element=>element?getComputedStyle(element):{};
    let bg;
    for(let element=primary;element&&!bg;element=element.parentElement)bg=opaqueColor(computed(element).backgroundColor);
    bg ||= opaqueColor(computed(document.body).backgroundColor)||opaqueColor(computed(document.documentElement).backgroundColor);
    const light=bg?bg.rgb[0]*0.2126+bg.rgb[1]*0.7152+bg.rgb[2]*0.0722>160:false;
    const dim=!light&&bg&&Math.max(...bg.rgb)>12;
    const palette=light?{bg:'#fff',fg:'#0f1419',muted:'#536471',border:'#eff3f4'}:dim?{bg:'#15202b',fg:'#f7f9f9',muted:'#8b98a5',border:'#38444d'}:{bg:'#000',fg:'#e7e9ea',muted:'#71767b',border:'#2f3336'};
    const article=postArticles(primary)[0];
    const text=(article&&DOM?.bodyNodes?.(article)?.[0])||article?.querySelector('[data-testid="tweetText"]')||article||primary;
    const type=computed(text), primaryStyle=computed(primary), postStyle=computed(article);
    const border=parseFloat(primaryStyle.borderRightWidth)>0?opaqueColor(primaryStyle.borderRightColor):parseFloat(postStyle.borderBottomWidth)>0?opaqueColor(postStyle.borderBottomColor):null;
    const values={
      '--gf-bg':bg?.value||palette.bg,'--gf-fg':opaqueColor(type.color)?.value||palette.fg,
      '--gf-muted':opaqueColor(computed(article?.querySelector('time')).color)?.value||palette.muted,
      '--gf-border':border?.value||palette.border,'--gf-accent':light?'#0072b1':'#1d9bf0',
      '--gf-font':type.fontFamily||'system-ui,-apple-system,"Segoe UI",sans-serif',
      '--gf-size':type.fontSize||'15px','--gf-leading':type.lineHeight&&type.lineHeight!=='normal'?type.lineHeight:'1.4',
      '--gf-scheme':light?'light':'dark'
    };
    const signature=JSON.stringify(values);if(signature===themeSignature)return;themeSignature=signature;
    for(const [name,value] of Object.entries(values))overlay.style.setProperty(name,value);
  }
  function rowGeometry(article) {
    const cell=modernPost(article)?postRow(article):article.closest('[data-testid="cellInnerDiv"]');
    const own=cell?postArticles(cell):[];
    const frame=own.length===1&&own[0]===article?cell:article,rect=frame.getBoundingClientRect();
    let borderWidth=0,borderColor='var(--gf-border,#2f3336)',borderTop=rect.bottom,borderDistance=Infinity;
    const sample=node=>{
      const box=node.getBoundingClientRect();
      // Full-width native row dividers only; quoted posts and media frames must
      // not create extra rail lines. Keep the border's own fractional position.
      if(box.width<rect.width-2||Math.abs(box.bottom-rect.bottom)>2)return;
      const style=getComputedStyle(node),width=parseFloat(style.borderBottomWidth)||0;
      if(width<=0||style.borderBottomStyle==='none'||style.borderBottomStyle==='hidden')return;
      const distance=Math.abs(box.bottom-rect.bottom);
      if(distance>borderDistance)return;
      borderWidth=width;borderColor=nativeRuleColor(style.borderBottomColor)||borderColor;
      borderTop=box.bottom-width;borderDistance=distance;
    };
    // Thread cells can contain several articles. Even when the content frame is
    // the article, its divider may belong to a parent within that shared cell.
    for(let node=article;node;node=node.parentElement){sample(node);if(node===(cell||article))break;}
    if(!borderWidth&&cell){
      // X may put a divider on a sibling wrapper. A bounded, shallow walk avoids
      // traversing media/quoted content on every scroll frame.
      let level=[cell],visited=0;
      for(let depth=0;depth<4&&level.length&&visited<48;depth++){
        const next=[];
        for(const parent of level)for(const child of parent.children){
          if(++visited>48)break;
          if(child===article||child.tagName==='ARTICLE')continue;
          sample(child);next.push(child);
        }
        level=next;
      }
    }
    return {rect,borderWidth,borderColor,borderTop};
  }
  function nativeCellSeparators(cell,primaryRect,viewport) {
    const rect=cell.getBoundingClientRect(),lines=[];
    if(rect.height<=0||rect.bottom<=0||rect.top>=viewport.height)return lines;
    const sample=element=>{
      const box=element.getBoundingClientRect();
      // Only native lines spanning the unmodified center column qualify.
      if(box.width<=0||Math.abs(box.left-primaryRect.left)>2||Math.abs(box.right-primaryRect.right)>2)return;
      const style=getComputedStyle(element);
      if(element.hidden||element.hasAttribute('hidden')||style.display==='none'||['hidden','collapse'].includes(style.visibility)||Number.parseFloat(style.opacity)===0)return;
      for(const edge of ['Top','Bottom']) {
        const width=parseFloat(style['border'+edge+'Width'])||0,color=nativeRuleColor(style['border'+edge+'Color']);
        if(width>0&&color&&style['border'+edge+'Style']!=='none'&&style['border'+edge+'Style']!=='hidden')
          lines.push({top:edge==='Top'?box.top:box.bottom-width,width,color});
      }
      // X also paints dividers as thin filled elements inside padded spacers.
      // Their own position, not the enclosing cell's bottom, is the boundary.
      const fill=nativeRuleColor(style.backgroundColor);
      if(box.height>0&&box.height<=2&&fill&&!(parseFloat(style.borderTopWidth)||parseFloat(style.borderBottomWidth)))
        lines.push({top:box.top,width:box.height,color:fill});
    };
    let level=[cell],visited=0;
    for(let depth=0;depth<5&&level.length&&visited<64;depth++) {
      const next=[];
      for(const element of level) {
        if(++visited>64)break;
        if(element.matches?.('form, [data-media-upload-dropzone], superx-draft-panel, superx-draft-action, superx-post-check'))continue;
        if(element!==cell&&(element.getAttribute('data-testid')==='cellInnerDiv'||element.matches?.('li[data-index]')))continue;
        sample(element);
        // A native post's own top/bottom border is a row boundary. Its body,
        // quotes and media borders are not, even if a nested card is wide.
        if(element.tagName!=='ARTICLE')next.push(...element.children);
      }
      level=next;
    }
    return lines;
  }
  function syncNativeCells(primary,primaryRect) {
    const cells=new Set();
    const postRows=primary&&primaryRect?new Set(postArticles(primary).map(postRow)):new Set();
    const candidates=primary&&primaryRect?new Set([
      ...primary.querySelectorAll('[data-testid="cellInnerDiv"], li[data-index], [role="separator"]'),
      ...postRows
    ]):[];
    for(const cell of candidates) {
      if(!cell||cell.parentElement?.closest('article')||cell.closest('form, [data-media-upload-dropzone], superx-draft-panel, superx-draft-action'))continue;
      if(cell.parentElement?.closest('[data-testid="cellInnerDiv"], li[data-index]')&&!postRows.has(cell))continue;
      const rect=cell.getBoundingClientRect();
      if(rect.width<=0||Math.abs(rect.left-primaryRect.left)>2||Math.abs(rect.right-primaryRect.right)>2)continue;
      cells.add(cell);if(!observedNativeCells.has(cell))resizeObserver?.observe(cell);
    }
    for(const cell of observedNativeCells)if(!cells.has(cell))resizeObserver?.unobserve(cell);
    observedNativeCells.clear();for(const cell of cells)observedNativeCells.add(cell);
    return cells;
  }
  function postBoundarySeparators(cell,lines,rows,articles) {
    // Observing a native row does not make it a fact-check row. Notifications,
    // suggestions and other modules can resize the feed, but their interior
    // boundaries must leave the otherwise empty answer rail uninterrupted.
    if(articles.some(article=>cell===article||cell.contains(article)))return lines;
    const rect=cell.getBoundingClientRect();
    const spacer=rect.height<=16&&!String(cell.textContent||'').trim()&&
      !cell.querySelector('a[href], button, input, textarea, img, video, article');
    const near=(first,second,width)=>Math.abs(first-second)<=Math.max(2,width);
    return lines.filter(line=>rows.some(row=>
      near(line.top,row.rect.top,line.width)||near(line.top+line.width,row.rect.top,line.width)||
      near(line.top,row.rect.bottom,line.width)||near(line.top+line.width,row.rect.bottom,line.width)||
      spacer&&(near(rect.bottom,row.rect.top,line.width)||near(rect.top,row.rect.bottom,line.width))));
  }
  function positionSeparators(items,bounds,viewport,headerHeight,extraLines=[]) {
    const ordered=items.slice().sort((a,b)=>a.rect.top-b.rect.top),lines=[...extraLines];
    for(const item of ordered)if(item.borderWidth>0)lines.push({top:item.borderTop,width:item.borderWidth,color:item.borderColor});
    // Extend the timeline's first-post boundary across the otherwise empty
    // rail above its first answer, including at the initial feed position.
    const first=ordered[0];
    if(first&&!lines.some(line=>Math.abs(line.top-first.rect.top)<=Math.max(1,line.width))){const width=first.borderWidth||1;lines.push({top:first.rect.top-width,width,color:first.borderColor});}
    const visibleLines=Layout.placeRailSeparators(lines,viewport,{headerHeight});
    const geometry={left:bounds.left,top:headerHeight,width:bounds.width,height:Math.max(0,viewport.height-headerHeight)};
    for(const [name,value] of Object.entries(geometry))if(railSeparators.style[name]!==value+'px')railSeparators.style[name]=value+'px';
    while(railSeparators.children.length>visibleLines.length)railSeparators.children[railSeparators.children.length-1].remove();
    visibleLines.forEach((line,index)=>{
      let rule=railSeparators.children[index];if(!rule){rule=node('div','rail-separator');railSeparators.append(rule);}
      const styles={top:line.top-headerHeight+'px',height:line.width+'px',background:line.color};
      for(const [name,value] of Object.entries(styles))if(rule.style[name]!==value)rule.style[name]=value;
    });
  }
  function syncNativeHeaders(targets=[]) {
    const next=new Set(targets);
    for(const node of observedNativeHeaders)if(!next.has(node))resizeObserver?.unobserve(node);
    for(const node of next)if(!observedNativeHeaders.has(node))resizeObserver?.observe(node,{box:'border-box'});
    observedNativeHeaders.clear();for(const node of next)observedNativeHeaders.add(node);
  }
  function primaryHeaderTabs(primary) {
    if(DOM?.isModern?.(primary)) {
      const modernHeader=DOM.pageHeader(primary);
      // Do not reinterpret a composer's tablist as navigation while the real
      // sticky header has a transient zero size during a layout transition.
      syncNativeHeaders(modernHeader?[modernHeader]:[]);
      const rect=modernHeader?.getBoundingClientRect();
      return rect&&rect.width>0&&rect.height>0&&rect.height<=160?modernHeader:null;
    }
    const firstContent=primary.querySelector('[data-testid="cellInnerDiv"], article[data-testid="tweet"], [data-testid="tweetTextarea_0"]');
    const beforeContent=tabs=>{
      if(!firstContent)return true;
      // Compare DOM branches, not viewport coordinates: a real profile/feed
      // navigation still precedes its posts after those posts scroll above it.
      const ancestors=new Set();
      for(let node=tabs;node;node=node.parentElement)ancestors.add(node);
      let common=firstContent;
      while(common&&!ancestors.has(common))common=common.parentElement;
      if(!common||common===tabs||common===firstContent)return false;
      let tabBranch=tabs,contentBranch=firstContent;
      while(tabBranch.parentElement!==common)tabBranch=tabBranch.parentElement;
      while(contentBranch.parentElement!==common)contentBranch=contentBranch.parentElement;
      for(const child of common.children){if(child===tabBranch)return true;if(child===contentBranch)return false;}
      return false;
    };
    const candidates=Array.from(primary.querySelectorAll('[role="tablist"], [data-testid="grokFirstDemoHeader"]')).filter(tabs=>{
      // Inline reply media controls also use role=tablist (inside toolBar and
      // cellInnerDiv). They must never move the header or clip existing answers.
      if(!tabs.isConnected||tabs.closest('article, [data-testid="cellInnerDiv"], [data-testid="toolBar"], form, [role="textbox"]')||!beforeContent(tabs))return false;
      for(let node=tabs;node;node=node.parentElement){
        if(node.hidden||node.hasAttribute('hidden')||node.hasAttribute('inert')||node.getAttribute('aria-hidden')==='true'||
            node.hasAttribute('contenteditable')&&node.getAttribute('contenteditable')!=='false'||node.getAttribute('data-testid')?.startsWith('tweetTextarea_'))return false;
        const style=getComputedStyle(node);
        if(style.display==='none'||['hidden','collapse'].includes(style.visibility)||style.contentVisibility==='hidden'||Number.parseFloat(style.opacity)===0)return false;
        if(node===primary)break;
      }
      return true;
    });
    // Fonts and CSS size transitions need not produce a DOM mutation. Observe
    // navigation containers up to the feed branch, including temporary zero
    // sizes, so they can recover without waiting for a scroll or resize.
    const selected=candidates.find(tabs=>{const rect=tabs.getBoundingClientRect();return rect.width>0&&rect.height>=32&&rect.height<=100;});
    const targets=new Set();
    for(let node=selected||candidates[0];node&&node!==primary&&!(firstContent&&node.contains(firstContent));node=node.parentElement)targets.add(node);
    syncNativeHeaders(targets);
    return selected;
  }
  function headerGeometry(primary,viewport) {
    const tabs=primaryHeaderTabs(primary);
    let source=tabs,rect=tabs?.getBoundingClientRect(),borderWidth=1;
    const modern=DOM?.isModern?.(primary);
    if(rect&&rect.height>=32&&rect.height<=(modern?160:100)) {
      for(let node=tabs;node&&node!==primary;node=node.parentElement) {
        const candidate=node.getBoundingClientRect(),width=parseFloat(getComputedStyle(node).borderBottomWidth)||0;
        if(candidate.height>(modern?170:110))break;
        if(width>0&&Math.abs(candidate.bottom-rect.bottom)<2){source=node;rect=candidate;borderWidth=width;break;}
      }
      if(source===tabs)borderWidth=parseFloat(getComputedStyle(source).borderBottomWidth)||0;
      // A partially clipped tab bar keeps its visible bottom edge. Once the
      // source bar is entirely offscreen, dock our controls at the viewport top.
      if(rect.bottom<=0||rect.top>=viewport.height)return {top:0,height:Math.min(modern?rect.height:53,viewport.height),borderWidth};
      const top=Math.max(0,rect.top),height=Math.max(0,Math.min(viewport.height,rect.bottom)-top);
      return {top,height,borderWidth};
    }
    return {top:0,height:Math.min(53,viewport.height),borderWidth};
  }
  function currentRailBounds() {
    if(syncXModalVisibility())return {hidden:true,reason:'x-modal-open',left:0,top:0,width:0,height:0};
    const viewport={width:document.documentElement.clientWidth||innerWidth,height:innerHeight};
    const primary=primaryColumn(),sidebar=sidebarColumn(primary);
    return Layout.railBounds(primary?.getBoundingClientRect(),sidebar?.getBoundingClientRect(),viewport);
  }
  function pauseUnseenRailQueue({preserveStarted=false}={}) {
    // No room for the result means no new paid work. Preserve requests whose
    // START has arrived, and only cancel work that is still waiting to begin.
    cancelDwellTimer();queue.clear();
    for(const entry of allEntries()){entry.pending=false;entry.since=0;}
    for(const [id,request] of requests)if(request.task==='comments'?['queued','retry-wait'].includes(request.entry.commentStatus):['queued','retry-wait'].includes(request.entry.status)) {
      if(request.railCancellation||explicitRequest(request)||preserveStarted&&request.started)continue;
      request.railCancellation=true;
      // Leave the request attached until cancellation is acknowledged. It may
      // already be running while the START message is still crossing the port.
      post({type:'CANCEL_IF_QUEUED',requestId:id,...(preserveStarted?{preserveStarted:true}:{})});
    }
  }
  function positionCards() {
    const blocked=syncXModalVisibility();
    const retained=allEntries().some(entry=>entry.latestText||entry.status==='running')||[...requests.values()].some(explicitRequest);
    overlay.hidden=document.hidden || !settings.enabled&&!retained || !supportedPage()||blocked;
    if(overlay.hidden){
      hideTriggerGuide();
      if(blocked){rail.hidden=railHeader.hidden=railExpand.hidden=railSeparators.hidden=true;for(const entry of allEntries())entry.card.hidden=true;pauseUnseenRailQueue();}
      syncNativeCells(null,null);syncNativeHeaders();return;
    }
    // Focusing a descendant can scroll an overflow-hidden ancestor. Only each
    // answer box should scroll; keep the fixed rail and row hosts stationary.
    if(overlay.scrollTop)overlay.scrollTop=0;
    if(overlay.scrollLeft)overlay.scrollLeft=0;
    const items=[],nativeRows=[];
    const geometryByArticle=new Map();
    // Decorations follow all native rows, even when a row has no analysis
    // entry. They never depend on request state or answer content clipping.
    for(const article of postArticles()){
      const rect=article.getBoundingClientRect();if(rect.width<=0||rect.height<=0)continue;
      const geometry=rowGeometry(article);geometryByArticle.set(article,geometry);nativeRows.push(geometry);
    }
    for(const entry of entries.values()) {
      if(entry.card.scrollTop)entry.card.scrollTop=0;
      if(entry.card.scrollLeft)entry.card.scrollLeft=0;
      if(!entry.article.isConnected||!nativeEntryCurrent(entry)){entry.card.hidden=true;continue;}
      const geometry=geometryByArticle.get(entry.article)||rowGeometry(entry.article);
      items.push({id:entry,...geometry});
    }
    const viewport={width:document.documentElement.clientWidth||innerWidth,height:innerHeight};
    const primary=primaryColumn();
    const sidebar=sidebarColumn(primary);
    const primaryRect=primary?.getBoundingClientRect(),nativeCells=syncNativeCells(primary,primaryRect);
    const bounds=Layout.railBounds(primaryRect,sidebar?.getBoundingClientRect(),viewport);
    rail.hidden=railHeader.hidden=railSeparators.hidden=bounds.hidden||collapsed;railExpand.hidden=bounds.hidden||!collapsed;
    if(bounds.hidden){hideTriggerGuide();syncNativeHeaders();pauseUnseenRailQueue();for(const item of items)item.id.card.hidden=true;return;}
    syncTheme(primary);
    for(const entry of entries.values())syncPostControl(entry);
    const header=headerGeometry(primary,viewport),headerHeight=header.top+header.height;
    syncTriggerGuide(headerHeight);
    railHeader.dataset.compact=String(bounds.width<310);
    railHeader.style.borderBottomWidth=header.borderWidth+'px';
    for(const [element,geometry] of [[rail,bounds],[railHeader,{...bounds,top:header.top,height:header.height}],[railExpand,{left:bounds.left,top:header.top,width:32,height:header.height}]])for(const name of ['left','top','width','height']) {
      const value=geometry[name]+'px';if(element.style[name]!==value)element.style[name]=value;
    }
    if(collapsed){for(const item of items)item.id.card.hidden=true;return;}
    const extraLines=[],nativeArticles=[...geometryByArticle.keys()];
    for(const cell of nativeCells)extraLines.push(...postBoundarySeparators(cell,nativeCellSeparators(cell,primaryRect,viewport),nativeRows,nativeArticles));
    positionSeparators(nativeRows,bounds,viewport,headerHeight,extraLines);
    for(const placement of Layout.placeRailRows(items,viewport,{headerHeight})) {
      const entry=placement.id,card=entry.card;
      card.hidden=placement.hidden;
      if(placement.hidden)continue;
      const geometry={left:bounds.left,top:placement.top,width:bounds.width,height:placement.height};
      for(const name of ['left','top','width','height']) {
        const value=geometry[name]+'px';
        if(card.style[name]!==value)card.style[name]=value;
      }
      // Separators live above every card, so a clipped or overlapping card
      // cannot erase the native row boundary.
      const native=geometryByArticle.get(entry.article),visibleBorder=native?.borderWidth&&native.borderTop>=placement.visibleTop&&native.borderTop<placement.visibleBottom?Math.min(native.borderWidth,placement.visibleBottom-native.borderTop):0;
      const offset=placement.contentOffset+'px',height=Math.max(0,placement.contentHeight-visibleBorder)+'px';
      if(entry.ui.box.style.top!==offset)entry.ui.box.style.top=offset;
      if(entry.ui.box.style.height!==height)entry.ui.box.style.height=height;
    }
    tick();
  }
  function discardEntry(entry) {
    forgetCacheLookup(entry,true);
    removePostControl(entry);
    for(const [id,request] of requests)if(request.entry===entry){post({type:'CANCEL',requestId:id});requests.delete(id);}
    if(entry.answerFrame!==undefined)cancelAnimationFrame(entry.answerFrame);
    detachedEntries.delete(entry);entry.card.remove();
  }
  function removeEntry(article,entry,preserve=true) {
    forgetCacheLookup(entry,true);
    removePostControl(entry);
    observer.unobserve(article);resizeObserver?.unobserve(article);resizeObserver?.unobserve(entry.ui.box);
    visible.delete(article);queue.remove(entry.post.id);
    if(entry.answerFrame!==undefined)cancelAnimationFrame(entry.answerFrame);
    entry.answerFrame=undefined;entry.card.remove();entries.delete(article);
    if(!preserve||entry.path!==pageRouteKey()){discardEntry(entry);return;}
    entry.pending=false;entry.since=0;detachedEntries.add(entry);
    // START can be in transit. A conditional cancellation must leave both the
    // subscription and its concurrency lease intact if work has already begun.
    for(const [id,request] of requests)if(request.entry===entry&&!explicitRequest(request)&&
        (request.task==='comments'?['queued','retry-wait'].includes(entry.commentStatus):['queued','retry-wait'].includes(entry.status))&&!request.railCancellation){
      request.railCancellation=true;post({type:'CANCEL_IF_QUEUED',requestId:id});
    }
    pruneDetachedEntries();
  }
  function pruneDetachedEntries() {
    const active=new Set([...requests.values()].map(request=>request.entry));
    const completed=[...detachedEntries].filter(entry=>!active.has(entry));
    for(const entry of completed.slice(0,Math.max(0,completed.length-100)))detachedEntries.delete(entry);
  }
  function scan() {
    if(syncXModalVisibility()){scheduleLayout();return;}
    if(pageRouteKey()!==lastPath){
      clearHoverChecks();
      for(const entry of allEntries())forgetCacheLookup(entry,true);
      cancelDwellTimer();historySeen.clear();historyPending.clear();historyRetryAt=0;lastPath=pageRouteKey();queue.clear();post({type:'CANCEL_ALL'});requests.clear();draftComposer?.reset();
      for(const entry of allEntries()){
        clearRetries(entry);entry.since=0;entry.pending=false;
        if(['queued','running','retry-wait'].includes(entry.status)){entry.status='new';renderAnswer(entry,'',true);refreshCard(entry);}
        if(['queued','running','retry-wait'].includes(entry.commentStatus)){entry.commentStatus='error';entry.commentError='status.cancelled';refreshComments(entry);}
      }
      detachedEntries.clear();
    }
    const currentArticles=postArticles();
    for(const [article,entry] of entries)if(!article.isConnected||!currentArticles.includes(article)&&(modernPost(article)||inGrokDrawer(article)))removeEntry(article,entry);
    if(!supportedPage()){scheduleLayout();return;}
    for(const article of currentArticles) {
      const data=Core.extractPost(article);if(!data){const previous=entries.get(article);if(previous)removeEntry(article,previous);continue;}
      const signature=JSON.stringify([Core.postFingerprint(data),Boolean(data.isPromoted)]);let entry=entries.get(article);
      const mediaSnapshot=postMediaSnapshot(article);
      if(entry){entry.path=pageRouteKey();entry.mediaSnapshot=mediaSnapshot;updateHistorySnapshot(entry,data);}
      if(entry&&entry.signature===signature&&entry.card.isConnected){syncPostControl(entry);continue;}
      if(entry&&entry.post.id===data.id&&(entry.post.text!==data.text||entry.post.language!==data.language))historySeen.delete(data.id);
      const identity=post=>Core.apiPostIdentity(post,settings);
      if(entry&&entry.card.isConnected&&
          Boolean(data.isPromoted)===Boolean(entry.post.isPromoted)&&identity(data)===identity(entry.post)) {
        // All API analysis uses the original URL and survives preview changes. Comment drafts still use
        // the supplied text, so cancel/clear only those when their input changes.
        if(Core.apiPostIdentity(data)!==Core.apiPostIdentity(entry.post)) {
          for(const [id,request] of requests)if(request.entry===entry&&request.task==='comments'){post({type:'CANCEL',requestId:id});requests.delete(id);}
          entry.commentStatus='idle';entry.comments=[];entry.commentUsage=null;entry.commentRequestDiagnostics=undefined;refreshComments(entry);refreshVerificationFailure(entry);
        }
        entry.post=data;entry.signature=signature;syncPostControl(entry);continue;
      }
      // A different post can reuse the same native article while scrolling.
      // Changing this post's Auto language instead invalidates its old input.
      if(entry)removeEntry(article,entry,entry.post.id!==data.id);
      for(const previous of detachedEntries)if(previous.post.id===data.id&&identity(previous.post)!==identity(data))discardEntry(previous);
      entry=[...detachedEntries].reverse().find(previous=>Boolean(previous.post.isPromoted)===Boolean(data.isPromoted)&&identity(previous.post)===identity(data));
      if(entry){
        detachedEntries.delete(entry);
        if(Core.apiPostIdentity(data)!==Core.apiPostIdentity(entry.post))clearComments(entry);
        entry.article=article;entry.post=data;entry.signature=signature;entry.since=0;
        renderAnswer(entry,entry.latestText||'',true);
      }else{
        entry={article,path:pageRouteKey(),post:data,signature,mediaSnapshot,status:'new',since:0,result:null,commentStatus:'idle',comments:[]};
        const {card,ui}=createCard(entry);entry.card=card;entry.ui=ui;
      }
      entry.mediaSnapshot=mediaSnapshot;
      updateHistorySnapshot(entry,data);
      overlayShadow.append(entry.card);entries.set(article,entry);observer.observe(article);
      resizeObserver?.observe(article);resizeObserver?.observe(entry.ui.box);
      entry.card.hidden=true;refreshCard(entry);
      if(eligibility(article).eligible)visible.add(article);
    }
    scheduleLayout();tick();
  }
  function refreshCard(entry) {
    entry.ui.box.setAttribute('aria-label',t('aria.result'));
    entry.ui.retry.textContent=t('common.retry');entry.ui.generateComments.textContent=t('common.generateComments');
    entry.ui.diagnosticLabel.textContent=t('common.diagnostics');
    if(entry.status==='new') {
      status(entry,!settings.enabled?'status.disabled':!connected&&!workerSleeping?(needsPageRefresh?'status.refreshRequired':'status.connectionLost'):!providerReady?needsProvider():entry.pending?'status.queued':triggerMode()==='custom'&&!automaticTrigger(entry)?'trigger.customHint':'status.waiting');
      note(entry,'');
      entry.ui.retry.hidden=true;
    }
    else if(entry.statusKey)status(entry,entry.statusKey,entry.statusVars);
    if(entry.noteKey)entry.ui.note.textContent=t(entry.noteKey);
    if(entry.cached)entry.ui.status.prepend(document.createTextNode(t('status.cached')+' · '));
    entry.ui.retry.disabled=!usableConnection()||!settings.enabled||['queued','running','retry-wait'].includes(entry.status)||wakeActions.has(wakeKey(entry,'analysis'));
    if(!providerReady)entry.ui.retry.hidden=true;
    else if(['done','error'].includes(entry.status))entry.ui.retry.hidden=false;
    refreshComments(entry);refreshRetries(entry);syncLoading(entry);refreshUsage(entry);syncPostControl(entry);
  }
  function automaticTrigger(entry) {
    if(entry.triggerSuppressed)return null;
    if(triggerMode()==='automatic')return 'automatic';
    if(triggerMode()!=='custom')return null;
    const main=Core.canonicalPostUrl(triggerPageURL());
    if(!main)return null;
    const mainId=main.match(/\/status\/(\d+)$/)?.[1];
    if(String(entry.post.id)===mainId)return settings.customTriggers.detailMain?'detail-main':null;
    if(!settings.customTriggers.detailReplies)return null;
    const mainEntry=[...entries.values()].find(item=>String(item.post.id)===mainId);if(!mainEntry)return null;
    const ordered=postArticles();
    if(ordered.indexOf(entry.article)<=ordered.indexOf(mainEntry.article))return null;
    const region=entry.article.closest('section[role="region"]'),mainRegion=mainEntry.article.closest('section[role="region"]');
    return region===mainRegion?'detail-reply':null;
  }
  function reconcileTriggerPolicy() {
    resetDwellWaits();
    for(const [requestId,request] of requests){
      if(request.task!=='analysis'||request.started||explicitRequest(request))continue;
      if(!Core.postTriggerAllowed(settings,request.triggerKind||'automatic',request.entry.post,triggerPageURL())&&!request.railCancellation){
        request.railCancellation=true;post({type:'CANCEL_IF_QUEUED',requestId,preserveStarted:true});
      }
    }
  }
  function clearHoverChecks(entry,kind) {
    const affected=new Set();
    for(const [key,value] of hoverChecks)if((!entry||value.entry===entry)&&(!kind||key===kind)){
      clearTimeout(value.timer);hoverChecks.delete(key);affected.add(value.entry);
    }
    for(const item of affected)syncPostHoverProgress(item);
  }
  function syncPostHoverProgress(entry) {
    const button=entry.checkButton;if(!button)return;
    const now=Date.now();let next;
    if(!button.disabled&&entry.status==='new'&&!document.hidden&&!pageSuspended){
      for(const state of hoverChecks.values())if(state.entry===entry&&!state.fired&&state.wait>0&&state.deadline>now&&(!next||state.deadline<next.deadline))next=state;
      if(next&&activePostRequest(entry))next=undefined;
    }
    if(!next){
      entry.hoverProgressState=undefined;
      if(!button.hasAttribute('data-hover-countdown'))return;
      button.removeAttribute('data-hover-countdown');button.removeAttribute('data-hover-trigger');
      button.style.removeProperty('--sp-hover-duration');button.style.removeProperty('--sp-hover-delay');return;
    }
    if(entry.hoverProgressState===next)return;
    entry.hoverProgressState=next;
    // Only the existing hover timer can submit a request. This CSS animation
    // shows its deadline without adding a per-frame loop or resetting on render.
    entry.hoverProgressPhase=entry.hoverProgressPhase==='a'?'b':'a';
    button.style.setProperty('--sp-hover-duration',next.wait+'ms');
    button.style.setProperty('--sp-hover-delay',-Math.max(0,now-next.startedAt)+'ms');
    button.setAttribute('data-hover-trigger',next.kind);
    button.setAttribute('data-hover-countdown',entry.hoverProgressPhase);
  }
  function triggerTargetReady(entry,kind) {
    if(document.hidden||pageSuspended||!supportedPage()||syncXModalVisibility()||entries.get(entry.article)!==entry||!entry.article.isConnected||entry.post.isPromoted||inGrokDrawer(entry.article))return false;
    if(!Core.postTriggerAllowed(settings,kind,entry.post,triggerPageURL()))return false;
    const data=Core.extractPost(entry.article);
    if(!data||data.id!==entry.post.id||Core.apiPostIdentity(data,settings)!==Core.apiPostIdentity(entry.post,settings)){scheduleScan();return false;}
    entry.post=data;
    return eligibility(entry.article).eligible;
  }
  function activePostRequest(entry) {
    const identity=Core.apiPostIdentity(entry.post,settings);
    return [...requests.values()].find(request=>request.task==='analysis'&&request.path===pageRouteKey()&&request.apiIdentity===identity);
  }
  function sharePostRequest(request,entry) {
    if(request.entry===entry)return;
    (request.followers||=new Set()).add(entry);syncSharedPost(request);
  }
  function syncSharedPost(request) {
    const source=request.entry;
    for(const entry of request.followers||[]){
      if(!nativeEntryCurrent(entry)){entry.card.hidden=true;continue;}
      if(Core.apiPostIdentity(entry.post,settings)!==request.apiIdentity){request.followers.delete(entry);continue;}
      for(const field of ['status','phase','result','cached','analysisRetry','keepRetryAnswer','verificationBase','verificationStarted','verificationStart','requestDiagnostics','verificationFailure','errorCode','statusKey','statusVars','noteKey','triggerSuppressed'])entry[field]=source[field];
      entry.pending=false;entry.since=0;entry.analysisUsage=source.analysisUsage?{...source.analysisUsage}:null;
      renderAnswer(entry,source.latestText||'',true);renderSources(entry,source.sourceList||[]);note(entry,source.noteKey||'');refreshCard(entry);
    }
  }
  function activatePost(entry,kind) {
    if(!triggerTargetReady(entry,kind))return;
    // Entering the button also enters its parent post. Keep a pending button
    // timer during the first-use guide so equal/longer hover waits can record
    // that actual button action without issuing a second analysis request.
    clearHoverChecks(entry,kind==='post-hover'&&!triggerGuideCompleted?'post-hover':undefined);
    if(collapsed)setCollapsed(false,true);
    const active=activePostRequest(entry);if(active){sharePostRequest(active,entry);completeTriggerGuide(kind);return;}
    if(kind!=='manual'&&entry.status!=='new'){if(entry.status==='done')completeTriggerGuide(kind);scheduleLayout();return;}
    submit(entry,kind==='manual'&&entry.status!=='new',kind,true);
  }
  function hideTriggerGuide() {
    triggerGuide.hidden=true;triggerGuideEntry=null;
  }
  function completeTriggerGuide(kind) {
    if(triggerMode()!=='custom'||!['manual','button-hover'].includes(kind))return;
    if(triggerGuideCompleted){if(triggerGuideCompletionPending)post({type:'COMPLETE_TRIGGER_GUIDE'});return;}
    triggerGuideCompleted=true;triggerGuideCompletionPending=true;hideTriggerGuide();
    post({type:'COMPLETE_TRIGGER_GUIDE'});
  }
  function syncTriggerGuide(headerBottom=0) {
    // A single, out-of-flow hint on Home. It must not become a new trigger,
    // alter X's layout, or be mistaken for the separate draft-check button.
    if(triggerGuideCompleted||triggerGuideDismissed||!hasConfig||awaitingConfig||triggerMode()!=='custom'||!settings.enabled||!settings.customTriggers.manual||!usableConnection()||document.hidden||pageSuspended||!/^\/(?:home)?\/?$/.test(location.pathname)){
      hideTriggerGuide();return;
    }
    const viewportWidth=document.documentElement.clientWidth||innerWidth;
    const eligible=entry=>{
      if(!entry||entries.get(entry.article)!==entry||!entry.article.isConnected||!entry.checkHost?.isConnected||entry.checkButton?.disabled||!nativeEntryCurrent(entry))return false;
      const rect=entry.checkHost.getBoundingClientRect();
      return rect.width>0&&rect.height>0&&rect.top>=Math.max(12,headerBottom)&&rect.bottom<=innerHeight-12&&rect.left>=12&&rect.right<=viewportWidth-12;
    };
    const entry=eligible(triggerGuideEntry)?triggerGuideEntry:[...entries.values()].find(eligible);
    if(!entry){hideTriggerGuide();return;}
    triggerGuideEntry=entry;
    const text=t(settings.customTriggers.buttonHover?'guide.buttonBoth':'guide.buttonClick');
    if(guideCopy.textContent!==text)guideCopy.textContent=text;
    const dismiss=t('guide.dismiss');guideDismiss.setAttribute('aria-label',dismiss);guideDismiss.title=dismiss;
    triggerGuide.lang=uiLanguage;triggerGuide.dir=uiLanguage==='ar'?'rtl':'ltr';triggerGuide.dataset.postId=entry.post.id;
    const anchor=entry.checkHost.getBoundingClientRect();
    triggerGuide.hidden=false;
    const box=triggerGuide.getBoundingClientRect(),center=anchor.left+anchor.width/2;
    const left=Math.max(12,Math.min(viewportWidth-box.width-12,center-box.width+28));
    const below=anchor.bottom+10,above=anchor.top-box.height-10;
    const placement=below+box.height<=innerHeight-12?'below':'above';
    if(placement==='above'&&above<Math.max(12,headerBottom)){hideTriggerGuide();return;}
    const top=placement==='below'?below:above;
    triggerGuide.dataset.placement=placement;
    triggerGuide.style.setProperty('--guide-arrow',Math.max(16,Math.min(box.width-24,center-left-4))+'px');
    for(const [name,value] of Object.entries({left:left+'px',top:top+'px'}))if(triggerGuide.style[name]!==value)triggerGuide.style[name]=value;
  }
  function armHover(entry,kind,event) {
    if(event?.isTrusted!==true||event.pointerType&&event.pointerType!=='mouse'||document.hasFocus?.()===false||Date.now()<hoverBlockedUntil||!triggerTargetReady(entry,kind))return;
    const target=event.target?.closest?.('article');
    if(target&&target!==entry.article)return;
    const existing=hoverChecks.get(kind);
    if(existing?.entry===entry)return;
    clearHoverChecks(undefined,kind);
    const wait=kind==='post-hover'?settings.customTriggers.postHoverMs:settings.customTriggers.buttonHoverMs;
    const startedAt=Date.now(),state={entry,kind,wait,startedAt,deadline:startedAt+wait,timer:undefined,fired:false};hoverChecks.set(kind,state);
    syncPostHoverProgress(entry);
    state.timer=setTimeout(()=>{
      if(hoverChecks.get(kind)!==state)return;
      if(document.hasFocus?.()===false){clearHoverChecks(entry);return;}
      if(kind==='button-hover'&&(!entry.checkHost?.isConnected||!entry.article.contains(entry.checkHost)||
          !entry.checkHost.nextElementSibling?.contains(entry.checkReference)||postControlLocation(entry)?.reference!==entry.checkReference)){
        clearHoverChecks(entry,kind);return;
      }
      state.fired=true;activatePost(entry,kind);
      // A completed hover cannot keep starting timers on every pointermove.
      hoverChecks.set(kind,state);
      syncPostHoverProgress(entry);
    },wait);
  }
  function removePostControl(entry) {
    clearHoverChecks(entry);
    for(const [name,handler] of entry.postHoverListeners||[])entry.hoverArticle?.removeEventListener(name,handler);
    entry.postHoverListeners=null;entry.hoverArticle=null;
    removeCheckButton(entry);
  }
  function removeCheckButton(entry) {
    clearHoverChecks(entry,'button-hover');
    entry.checkHost?.remove();entry.checkHost=null;entry.checkButton=null;entry.checkReference=null;
    entry.hoverProgressState=undefined;entry.controlSpacing=undefined;
  }
  function postControlLocation(entry) {
    const location=DOM?.controls?.(entry.article,element=>{
      const box=element.getBoundingClientRect();
      return box.width>0&&box.height>0;
    });
    if(!location)return null;
    const {author,header:row,anchor,reference,peer,isMore}=location;
    const box=reference.getBoundingClientRect(),hovered=reference.matches(':hover');
    const svg=reference.querySelector('svg')||peer?.querySelector('svg'),iconRect=svg?.getBoundingClientRect();
    if(modernPost(entry.article)) {
      const style=getComputedStyle(reference),iconStyle=getComputedStyle(svg||reference);
      const cssVar=name=>style.getPropertyValue?.(name)?.trim();
      const foreground=cssVar(isMore?'--x-fg-tertiary':'--x-fg-secondary')||
        (hovered&&entry.checkHost?.style.getPropertyValue('--sp-fg'))||iconStyle.color||style.color||'#71767b';
      const background=cssVar('--x-btn-ghost-hover')||cssVar('--x-hover-subtle')||'color-mix(in srgb, currentColor 8%, transparent)';
      // Computed width is the icon's layout size; its bounding box also includes
      // X's transient hover transform and must not resize our neighbour.
      return {author,row,anchor,reference,peer,isMore,icon:Math.max(12,Math.min(24,parseFloat(iconStyle.width)||iconRect?.width||16)),size:Math.min(40,box.height),width:Math.min(40,box.width),halo:{width:box.width,height:box.height},foreground,hoverForeground:cssVar('--x-fg-primary')||foreground,hoverBackground:background,pressedBackground:cssVar('--x-btn-ghost-pressed')||background,modern:true};
    }
    const icon=Math.min(26,Math.max(14,iconRect?.width||20));
    // X keeps the icon's small layout box and paints a larger rounded hover
    // background in an absolutely positioned child. Match that paint without
    // widening the action row or changing the native button.
    let halo={width:Math.max(34,icon+16),height:Math.max(34,(iconRect?.height||icon)+16)};
    for(const element of [...reference.querySelectorAll('div, span')].slice(0,32).concat(reference)){
      const style=getComputedStyle(element),rect=element.getBoundingClientRect();
      if(element!==reference&&style.position!=='absolute')continue;
      if(rect.width<icon||rect.height<icon||rect.width>64||rect.height>64||parseFloat(style.borderRadius)<Math.min(rect.width,rect.height)/3)continue;
      if(!Number.isFinite(parseFloat(style.borderRadius)))continue;
      halo={width:rect.width,height:rect.height};break;
    }
    // The wrapper may inherit the page's white/black text while the actual
    // Grok symbol is muted. Do not save its transient blue hovered color.
    const colorSource=hovered?(peer||reference):reference;
    const foreground=hovered&&!peer?(entry.checkHost?.style.getPropertyValue('--sp-fg')||overlay.style.getPropertyValue('--gf-muted')||'#71767b'):
      getComputedStyle(colorSource.querySelector('svg')||colorSource).color||'#71767b';
    return {author,row,anchor,reference,peer,isMore,icon,size:Math.min(40,box.height),width:Math.min(40,box.width),halo,foreground};
  }
  function postControlInk(button) {
    const svg=button?.querySelector('svg');
    if(!svg||typeof svg.getBBox!=='function')return null;
    try {
      const ink=svg.getBBox(),view=svg.viewBox?.baseVal,box=svg.getBoundingClientRect(),style=getComputedStyle(svg);
      if(!view||!(view.width>0&&view.height>0&&ink.width>0&&ink.height>0))return null;
      const aspect=svg.getAttribute('preserveAspectRatio')||'xMidYMid meet';
      if(!/^(?:xMidYMid(?:\s+meet)?|none)$/.test(aspect))return null;
      // CSS layout dimensions omit the native icon's temporary hover scale.
      const width=parseFloat(style.width)||box.width,height=parseFloat(style.height)||box.height;
      const scaleX=width/view.width,scaleY=height/view.height,uniform=Math.min(scaleX,scaleY);
      const sx=aspect==='none'?scaleX:uniform,sy=aspect==='none'?scaleY:uniform;
      const left=(box.left+box.right-width)/2+(width-view.width*sx)/2+(ink.x-view.x)*sx;
      const top=(box.top+box.bottom-height)/2+(height-view.height*sy)/2+(ink.y-view.y)*sy;
      return {left,right:left+ink.width*sx,top,bottom:top+ink.height*sy};
    } catch(_){return null;}
  }
  function postControlSpacing(entry,location) {
    const nativeGap=location.isMore&&parseFloat(getComputedStyle(location.row).columnGap);
    const fallback={gap:nativeGap>0&&nativeGap<=8?nativeGap:Math.min(6,Math.max(4,Math.round(location.icon*.3)))},peer=location.peer;
    if(!peer||peer===location.reference||!location.row.contains(peer))return fallback;
    const referenceBox=location.reference.getBoundingClientRect(),peerBox=peer.getBoundingClientRect();
    if(!(peerBox.width>0&&peerBox.height>0)||Math.abs((referenceBox.top+referenceBox.bottom-peerBox.top-peerBox.bottom)/2)>Math.max(referenceBox.height,peerBox.height)/3)return fallback;
    const gap=peerBox.left>=referenceBox.right?peerBox.left-referenceBox.right:referenceBox.left>=peerBox.right?referenceBox.left-peerBox.right:-1;
    if(gap<0||gap>64)return fallback;
    const distributed=/^space-/.test(getComputedStyle(location.row).justifyContent||'');
    const remembered=entry.controlSpacing;
    if(distributed&&location.row.contains(entry.checkHost)&&remembered?.row===location.row&&remembered.reference===location.reference&&remembered.peer===peer)return remembered.value;
    const referenceInk=postControlInk(location.reference),peerInk=postControlInk(peer);
    const inkGap=referenceInk&&peerInk?(peerBox.left>=referenceBox.right?peerInk.left-referenceInk.right:referenceInk.left-peerInk.right):-1;
    const value=inkGap>=0&&inkGap<=64?{gap,inkGap,leftInset:referenceInk.left-referenceBox.left,rightInset:referenceBox.right-referenceInk.right}:{gap};
    // Capture distributed rows before inserting our item; do not feed its own
    // width back into the native reference distance on every reconciliation.
    entry.controlSpacing={row:location.row,reference:location.reference,peer,value};
    return value;
  }
  function postControlMount(entry,location) {
    if(!location)return null;
    const {author}=location;
    const spacing=postControlSpacing(entry,location);
    const visibleChildren=row=>Array.from(row.children).filter(node=>node!==entry.checkHost&&!node.hidden&&getComputedStyle(node).display!=='none'&&node.getBoundingClientRect().width>0&&node.getBoundingClientRect().height>0);
    const spaced=(mount,previous,automaticStart=false)=>{
      const css=getComputedStyle(mount.row),reversed=css.flexDirection==='row-reverse';
      const rowGap=parseFloat(css.columnGap||css.gap)||0;
      const margin=(node,side)=>node?(parseFloat(getComputedStyle(node)[side])||0):0;
      const pixels=value=>Math.round(value*64)/64+'px';
      const anchorBox=mount.anchor.getBoundingClientRect(),referenceBox=location.reference.getBoundingClientRect();
      const towardsLeft=(css.direction==='rtl')!==reversed;
      // The approved 35-unit mark has a symmetric 34.27272-unit painted width.
      const ownInkInset=(location.width-location.icon*1.05*34.27272/35)/2;
      const baseGap=spacing.inkGap===undefined?spacing.gap:Math.max(0,spacing.inkGap-ownInkInset-(towardsLeft?spacing.rightInset:spacing.leftInset));
      const beforeGap=spacing.inkGap===undefined?spacing.gap+Math.max(0,(location.width-location.icon)/2):Math.max(0,spacing.inkGap-ownInkInset);
      let inset=referenceBox.left>=anchorBox.left-1&&referenceBox.right<=anchorBox.right+1?
        Math.max(0,towardsLeft?anchorBox.right-referenceBox.right:referenceBox.left-anchorBox.left):0;
      // A differently ordered inner group can put More before Grok visually.
      // Only compensate empty space; never move our hitbox over another button.
      if(inset>0){
        const start=towardsLeft?referenceBox.right:anchorBox.left,end=towardsLeft?anchorBox.right:referenceBox.left;
        const occupied=Array.from(mount.anchor.querySelectorAll('button, [role="button"], [tabindex], [data-testid="caret"], [data-slot="xds-menu-trigger"]')).some(node=>{
          if(node===location.reference||node.contains(location.reference)||location.reference.contains(node))return false;
          const box=node.getBoundingClientRect();
          return box.width>0&&box.height>0&&box.left<end&&box.right>start&&box.top<referenceBox.bottom&&box.bottom>referenceBox.top;
        });
        if(occupied)inset=0;
      }
      // Normalize our two edges instead of inheriting unlike nested row gaps.
      // Negative margins only cancel native gap; the final hitbox gap stays positive.
      const after=pixels(baseGap-rowGap-inset-margin(mount.anchor,reversed?'marginInlineEnd':'marginInlineStart'));
      const before=automaticStart?'auto':previous?pixels(beforeGap-rowGap-margin(previous,reversed?'marginInlineStart':'marginInlineEnd')):'0px';
      // The 32px native target can overhang a 16px action strip on both
      // sides. Preserve its actual center without increasing the flex line.
      const rowBox=mount.row.getBoundingClientRect();
      const contentTop=rowBox.top+(parseFloat(css.borderTopWidth)||0)+(parseFloat(css.paddingTop)||0);
      const contentBottom=rowBox.bottom-(parseFloat(css.borderBottomWidth)||0)-(parseFloat(css.paddingBottom)||0);
      const top=referenceBox.top-contentTop+(referenceBox.height-location.size)/2;
      const bottom=Math.min(0,contentBottom-contentTop-top-location.size);
      const align=mount.slot||top<0||bottom<0;
      return {...mount,slot:align,top:align?Math.round(top*64)/64:0,bottom:Math.round(bottom*64)/64,
        inlineStart:reversed?after:before,inlineEnd:reversed?before:after};
    };
    // Detail headers may place Subscribe/Follow before Grok in a roomy action
    // strip. Keep the control directly beside Grok instead of before that strip.
    const nativeChildren=visibleChildren(location.row),anchorIndex=nativeChildren.indexOf(location.anchor);
    if(location.row.contains(author)){
      const previous=nativeChildren[anchorIndex-1];
      return spaced({...location,slot:true},previous,previous?.contains(author));
    }
    if(anchorIndex>0)return spaced(location,nativeChildren[anchorIndex-1]);
    // Keep X's compact Grok/More group intact. Adding a third flex item inside
    // its fixed-width box can wrap that group and change virtualized row heights.
    for(let branch=location.row,parent=branch.parentElement;parent&&parent!==entry.article;branch=parent,parent=parent.parentElement){
      const css=getComputedStyle(parent);
      const ownsAuthor=parent.contains(author),isRow=['flex','inline-flex'].includes(css.display)&&['row','row-reverse'].includes(css.flexDirection||'row')&&!['wrap','wrap-reverse'].includes(css.flexWrap);
      if(!isRow){if(ownsAuthor)break;continue;}
      let previous=null;
      if(!ownsAuthor){
        const siblings=visibleChildren(parent),branchIndex=siblings.indexOf(branch);
        // A nested icon group may itself follow Subscribe/Follow. Stay after
        // that control rather than jumping before the entire header branch.
        if(branchIndex<=0)continue;
        previous=siblings[branchIndex-1];
      }
      return spaced({...location,row:parent,anchor:branch,slot:true},previous,ownsAuthor);
    }
    return location;
  }
  function syncPostControl(entry) {
    const custom=triggerMode()==='custom'&&settings.enabled&&!entry.post.isPromoted&&!inGrokDrawer(entry.article);
    if(!custom){removePostControl(entry);return;}
    const hoverArticle=postShell(entry.article);
    if(entry.hoverArticle!==hoverArticle){
      removePostControl(entry);entry.hoverArticle=hoverArticle;
      const enter=event=>armHover(entry,'post-hover',event),leave=()=>clearHoverChecks(entry);
      entry.postHoverListeners=[['pointerenter',enter],['pointermove',enter],['pointerleave',leave]];
      for(const [name,handler] of entry.postHoverListeners)hoverArticle.addEventListener(name,handler);
    }
    const location=settings.customTriggers.manual&&postControlMount(entry,postControlLocation(entry));
    if(!location){removeCheckButton(entry);return;}
    if(!entry.checkHost){
      const host=node('superx-post-check'),shadow=host.attachShadow({mode:'open'}),css=node('style');
      // The 35:33 symbol looks smaller inside a square icon box. Compensate in
      // paint only, including the progress layer, without growing the hitbox.
      css.textContent=`:host{display:inline-flex!important;flex:none!important;align-self:var(--sp-align,center)!important;align-items:center;justify-content:center;box-sizing:border-box!important;width:var(--sp-width,var(--sp-size,32px))!important;height:var(--sp-size,32px)!important;min-width:0!important;min-height:0!important;padding:0!important;border:0!important;margin:0!important;margin-inline-start:var(--sp-slot-start,0px)!important;margin-inline-end:var(--sp-slot-end,0px)!important;margin-block:var(--sp-slot-top,0px) var(--sp-slot-bottom,0px)!important;line-height:0!important;overflow:visible;overflow-anchor:none!important}*{box-sizing:border-box}.post-check{position:relative;display:inline-flex;align-items:center;justify-content:center;width:100%;height:100%;padding:0;border:0;border-radius:50%;background:transparent;color:var(--sp-fg,#71767b);cursor:pointer;overflow:visible;transition:color .2s}.post-check::before{content:"";position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:var(--sp-halo-width,36px);height:var(--sp-halo-height,36px);border-radius:9999px;background:transparent;pointer-events:none;transition:background-color .2s}.post-check:hover:not(:disabled){color:var(--sp-hover-fg,var(--sp-accent,#1d9bf0))}.post-check:hover:not(:disabled)::before{background:var(--sp-hover-bg,rgba(29,155,240,.1))}.post-check:active:not(:disabled)::before{background:var(--sp-pressed-bg,var(--sp-hover-bg,rgba(29,155,240,.1)))}.post-check:hover:not(:disabled) .symbol{transform:scale(calc(1.05 * var(--sp-hover-scale,1)))}.post-check:hover:not(:disabled) .symbol-progress{transform:translate(-50%,-50%) scale(calc(1.05 * var(--sp-hover-scale,1)))}.post-check[data-hover-countdown]:not(:disabled){color:var(--sp-fg,#71767b);transition:none}.post-check:focus-visible{outline:2px solid var(--sp-accent,#1d9bf0);outline-offset:2px}.post-check:disabled{cursor:default;opacity:.5}.symbol,.symbol-progress{position:relative;display:block;transform:scale(1.05);width:var(--sp-icon,20px);height:var(--sp-icon,20px);background:currentColor;mask:url(${JSON.stringify(symbolURL)}) center/contain no-repeat;-webkit-mask:url(${JSON.stringify(symbolURL)}) center/contain no-repeat}.symbol-progress{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%) scale(1.05);background:var(--sp-accent,#1d9bf0);clip-path:inset(0 100% 0 0);opacity:0;pointer-events:none}.post-check[data-hover-countdown] .symbol-progress{opacity:1;animation-duration:var(--sp-hover-duration);animation-delay:var(--sp-hover-delay,0ms);animation-timing-function:linear;animation-fill-mode:both}.post-check[data-hover-countdown="a"] .symbol-progress{animation-name:sp-hover-fill-a}.post-check[data-hover-countdown="b"] .symbol-progress{animation-name:sp-hover-fill-b}@keyframes sp-hover-fill-a{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0 0 0 0)}}@keyframes sp-hover-fill-b{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0 0 0 0)}}@media(prefers-reduced-motion:reduce){.post-check,.post-check::before{transition:none}.post-check[data-hover-countdown] .symbol-progress{animation:none;opacity:0}}`;
      const button=node('button','post-check'),mark=node('span','symbol'),progress=node('span','symbol-progress');button.type='button';mark.setAttribute('aria-hidden','true');progress.setAttribute('aria-hidden','true');button.append(mark,progress);shadow.append(css,button);
      for(const name of ['click','pointerdown','keydown'])host.addEventListener(name,event=>event.stopPropagation());
      button.addEventListener('click',event=>{event.preventDefault();event.stopPropagation();if(event.isTrusted===true)activatePost(entry,'manual');});
      for(const name of ['pointerenter','pointermove'])button.addEventListener(name,event=>armHover(entry,'button-hover',event));
      button.addEventListener('pointerleave',()=>clearHoverChecks(entry,'button-hover'));
      entry.checkHost=host;entry.checkButton=button;
    }
    const values={'--sp-size':location.size+'px','--sp-width':location.width+'px','--sp-icon':location.icon+'px','--sp-halo-width':location.halo.width+'px','--sp-halo-height':location.halo.height+'px','--sp-fg':location.foreground,'--sp-accent':'#1d9bf0','--sp-hover-fg':location.hoverForeground||'#1d9bf0','--sp-hover-bg':location.hoverBackground||'rgba(29,155,240,.1)','--sp-pressed-bg':location.pressedBackground||'rgba(29,155,240,.1)','--sp-hover-scale':location.modern?'1.1':'1','--sp-slot-start':location.inlineStart||'0px','--sp-slot-end':location.inlineEnd||'0px','--sp-align':location.slot?'flex-start':'center','--sp-slot-top':(location.top||0)+'px','--sp-slot-bottom':(location.bottom||0)+'px'};
    for(const [name,value] of Object.entries(values))if(entry.checkHost.style.getPropertyValue(name)!==value)entry.checkHost.style.setProperty(name,value);
    // A newly restored timeline must never see the fallback 32px control before
    // its actual native dimensions. Keep our control out of scroll-anchor selection.
    const remount=entry.checkHost.parentElement!==location.row||entry.checkHost.nextElementSibling!==location.anchor;
    if(remount||entry.checkReference!==location.reference){
      clearHoverChecks(entry,'button-hover');entry.hoverProgressState=undefined;entry.checkReference=location.reference;
    }
    if(remount)location.row.insertBefore(entry.checkHost,location.anchor);
    const running=['queued','running','retry-wait'].includes(entry.status),label=t(running?'trigger.checkingPost':entry.status==='new'?'trigger.checkPost':'trigger.recheckPost');
    entry.checkButton.title=label;entry.checkButton.setAttribute('aria-label',label);entry.checkButton.setAttribute('aria-busy',String(running));
    entry.checkButton.disabled=running||!usableConnection();
    syncPostHoverProgress(entry);
  }
  function eligibility(article) {
    return Core.visibilityEligibility(article.getBoundingClientRect(),{width:innerWidth,height:innerHeight},{minRatio:0,minVisiblePx:1});
  }
  function onFeedScroll(event) {
    const target=event?.target;
    // Captured scrolls include X's nested feed containers. A scroll within our
    // shadow rail is only reading the answer, so it must not postpone a post.
    const owned=target===overlay||event?.composedPath?.().includes(overlay)||Boolean(target?.nodeType&&overlay.contains(target));
    if(!owned){clearHoverChecks();hoverBlockedUntil=Date.now()+150;}
    if(!owned&&settings.dwellMs>0){
      cancelDwellTimer();queue.clear();const now=Date.now();
      for(const entry of allEntries())if(entry.status==='new'){
        entry.pending=false;
        entry.since=entry.article.isConnected&&visible.has(entry.article)&&eligibility(entry.article).eligible?now:0;
      }
      for(const [id,request] of requests)if(request.task==='analysis'&&['queued','retry-wait'].includes(request.entry.status)&&!explicitRequest(request)&&!request.force){
        request.scrollCancellation=true;
        const entry=request.entry;
        entry.since=entry.article.isConnected&&visible.has(entry.article)&&eligibility(entry.article).eligible?now:0;
        // A START can already be crossing the port. Keep this subscription
        // attached and ask the worker to cancel only if it truly has not begun.
        if(!request.railCancellation){request.railCancellation=true;post({type:'CANCEL_IF_QUEUED',requestId:id});}
      }
    }
    scheduleLayout();
  }
  function cancelDwellTimer() {
    if(dwellTimer!==undefined)clearTimeout(dwellTimer);
    dwellTimer=undefined;dwellDeadline=0;
  }
  function resetDwellWaits() {
    cancelDwellTimer();queue.clear();
    for(const entry of allEntries()){entry.since=0;entry.pending=false;}
  }
  function scheduleDwell(deadline) {
    if(!deadline){cancelDwellTimer();return;}
    if(dwellTimer!==undefined&&dwellDeadline===deadline)return;
    cancelDwellTimer();dwellDeadline=deadline;
    // One timeout wakes the earliest continuously visible post after scrolling
    // stops. It exists only while at least one visible post is waiting.
    dwellTimer=setTimeout(()=>{dwellTimer=undefined;dwellDeadline=0;tick();},Math.max(1,deadline-Date.now()));
  }
  function tick() {
    if(pageSuspended){resetDwellWaits();return;}
    const blocked=syncXModalVisibility();
    recordHistory();
    if(blocked){pauseUnseenRailQueue();return;}
    if(document.hidden || collapsed || !supportedPage()){resetDwellWaits();return;}
    if(currentRailBounds().hidden){pauseUnseenRailQueue();return;}
    if(pageRouteKey()!==lastPath){scheduleScan();return;}
    for(const article of visible){
      const entry=entries.get(article);if(!entry||!article.isConnected)continue;
      if(!eligibility(article).eligible){forgetCacheLookup(entry,true);continue;}
      restoreSavedAnswer(entry);
    }
    if(!settings.enabled || !providerReady){resetDwellWaits();return;}
    if(!connected){
      resetDwellWaits();
      if(workerSleeping&&[...visible].some(article=>{
        const entry=entries.get(article);return entry?.status==='new'&&automaticTrigger(entry)&&article.isConnected&&eligibility(article).eligible;
      }))connect();
      return;
    }
    if(awaitingConfig){resetDwellWaits();return;}
    const now=Date.now();let nextDwell=0;
    // Scrolling does not abandon a running paid request. Only withdraw work
    // that the worker confirms has not begun; retain its subscription meanwhile.
    for(const [id,request] of requests) {
      const entry=request.entry,queued=request.task==='comments'?['queued','retry-wait'].includes(entry.commentStatus):['queued','retry-wait'].includes(entry.status);
      if(!queued||request.railCancellation||explicitRequest(request))continue;
      if(entries.get(entry.article)!==entry||!eligibility(entry.article).eligible){
        entry.since=0;request.railCancellation=true;post({type:'CANCEL_IF_QUEUED',requestId:id});
      }
    }
    for(const article of visible) {
      const entry=entries.get(article);if(!entry||!article.isConnected)continue;
      const visibility=eligibility(article);
      if(!visibility.eligible){entry.since=0;entry.pending=false;queue.remove(entry.post.id);continue;}
      if(entry.status!=='new'||entry.cacheLookupId||entry.cacheLookupDeferred||!automaticTrigger(entry))continue;
      if(!entry.since)entry.since=now;
      const deadline=entry.since+settings.dwellMs;
      if(deadline>now){nextDwell=nextDwell?Math.min(nextDwell,deadline):deadline;continue;}
      entry.pending=queue.enqueue(entry.post,1/(1+Math.max(0,article.getBoundingClientRect().top)));refreshCard(entry);
    }
    let candidate;
    while((candidate=queue.take())) {
      const entry=[...entries.values()].find(e=>e.post.id===candidate.id&&e.status==='new'&&visible.has(e.article)&&now-e.since>=settings.dwellMs);
      if(!entry)continue;
      if(!eligibility(entry.article).eligible){entry.pending=false;refreshCard(entry);continue;}
      const kind=automaticTrigger(entry);if(kind)submit(entry,false,kind);
    }
    scheduleDwell(nextDwell);
  }
  function configureHistory(enabled,epoch) {
    const wasEnabled=historyEnabled;
    const nextEpoch=Number.isSafeInteger(epoch)?epoch:historyEpoch;
    if(nextEpoch!==historyEpoch){historyPending.clear();historyRetryAt=0;}
    historyEnabled=enabled!==false;historyEpoch=nextEpoch;historyLoaded=true;
    if(historyEnabled&&!wasEnabled)for(const entry of entries.values()){entry.historyPost=null;entry.historySignature='';}
    if(!historyEnabled){historySeen.clear();historyPending.clear();historyRetryAt=0;}
  }
  function historyPresentation(scope,value) {
    const all=selector=>Array.from(scope?.querySelectorAll?.(selector)||[]);
    const own=element=>{
      if(!scope||DOM?.owns&&!DOM.owns(element,scope))return false;
      if(!modernPost(scope))for(let parent=element.parentElement;parent&&parent!==scope;parent=parent.parentElement){
        if(parent.getAttribute('role')==='link'&&String(parent.tagName).toLowerCase()!=='a')return false;
      }
      return true;
    };
    const rawUsername=String(value?.username||value?.url?.match(/^https:\/\/(?:x|twitter)\.com\/([A-Za-z0-9_]+)\/status\//)?.[1]||'').replace(/^@/,'');
    const username=/^[A-Za-z0-9_]{1,15}$/.test(rawUsername)?rawUsername:'';
    const author=String(value?.author||'').trim();
    const displayName=author.replace(new RegExp('(?:^|\\s)@'+username+'(?:\\s.*)?$','i'),'').trim()||author;
    function avatarBranchVisible(link,source=link) {
      // X deliberately hides the avatar link from accessibility and paints a
      // background behind an opacity:0 IMG. Check the owned outer branch;
      // those two native avatar details do not make its metadata unavailable.
      if(!link.parentElement||!own(link.parentElement))return false;
      for(let node=source;node;node=node.parentElement){
        const css=getComputedStyle(node);
        const transparentImage=node===source&&String(node.tagName).toLowerCase()==='img';
        if(node.hidden||node.hasAttribute('hidden')||node.hasAttribute('inert')||css.display==='none'||
          ['hidden','collapse'].includes(css.visibility)||css.contentVisibility==='hidden'||!transparentImage&&Number.parseFloat(css.opacity)===0||
          node!==link&&!transparentImage&&node.getAttribute('aria-hidden')==='true')return false;
        if(node===scope)return true;
      }
      return false;
    }
    function profileAvatarUrl(raw) {
      try {
        const url=new URL(raw,location.href);
        return url.protocol==='https:'&&url.hostname==='pbs.twimg.com'&&!url.port&&!url.username&&!url.password&&
          /^\/profile_images\//.test(url.pathname)?url.href:'';
      } catch {return '';}
    }
    let avatarUrl='';
    for(const link of all('a[href]')) {
      let handle='';
      try {
        const url=new URL(link.getAttribute('href'),location.href);
        if(!/^(?:www\.)?(?:x\.com|twitter\.com)$/i.test(url.hostname))continue;
        handle=url.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/?$/)?.[1]||'';
      } catch {continue;}
      if(!handle||username&&handle.toLowerCase()!==username.toLowerCase()||!avatarBranchVisible(link))continue;
      avatarUrl=Array.from(link.querySelectorAll('img')).filter(image=>avatarBranchVisible(link,image))
        .map(image=>profileAvatarUrl(image.currentSrc||image.getAttribute('src'))).find(Boolean)||'';
      if(!avatarUrl)for(const node of link.querySelectorAll('*')) {
        if(!avatarBranchVisible(link,node))continue;
        const background=getComputedStyle(node).backgroundImage||'';
        const raw=background.match(/^url\(["']?(.*?)["']?\)$/)?.[1];
        avatarUrl=profileAvatarUrl(raw);if(avatarUrl)break;
      }
      if(avatarUrl)break;
    }
    if(!avatarUrl)avatarUrl=all('img').filter(own).map(image=>profileAvatarUrl(image.currentSrc||image.getAttribute('src'))).find(Boolean)||'';
    const media=[],seen=new Map();
    function appendMedia(raw,alt,video,element) {
      let url;try{url=new URL(raw,location.href);}catch{return;}
      if(url.protocol!=='https:'||url.hostname!=='pbs.twimg.com'||!/^\/(?:media|(?:ext_tw_|amplify_|tweet_)?video_thumb)\//.test(url.pathname))return;
      const type=video||/video_thumb\//.test(url.pathname)?'video':'image';
      const item={type,previewUrl:url.href,alt:String(alt||'')};
      const width=element?.naturalWidth||element?.videoWidth,height=element?.naturalHeight||element?.videoHeight;
      if(width>0&&height>0){item.width=width;item.height=height;}
      if(type==='video'&&Number.isFinite(element?.duration)&&element.duration>0)item.durationSeconds=element.duration;
      const previous=seen.get(url.pathname);
      if(previous!==undefined)media[previous]={...media[previous],...item};
      else if(media.length<4){seen.set(url.pathname,media.length);media.push(item);}
    }
    for(const element of all('img, video'))if(own(element)){
      const video=String(element.tagName).toLowerCase()==='video';
      appendMedia(video?element.poster||element.getAttribute('poster'):element.currentSrc||element.getAttribute('src'),video?'':element.getAttribute('alt'),video,element);
    }
    if(!media.length)for(const image of value?.images||[])appendMedia(Core.imageInputURL(image.url),image.alt,image.kind==='video-thumbnail');
    let textTruncated=value?.textTruncated===true;
    if(scope){
      textTruncated||=all('[data-testid="tweet-text-show-more-link"]').some(own);
      textTruncated||=Boolean(DOM?.bodyNodes?.(scope).some(body=>DOM.bodyExpanders(body).length||Number(body.scrollHeight)>Number(body.clientHeight)+1&&Number(body.clientHeight)>0));
    }
    return {version:1,displayName,username,avatarUrl,postedAt:value?.timestamp||'',textTruncated,media};
  }
  function updateHistorySnapshot(entry,value) {
    if(!historyEnabled)return;
    const presentation=historyPresentation(entry.article,value),quote=Array.isArray(value.quotedContext)?value.quotedContext[0]:null;
    if(quote){
      const roots=DOM?.quoteRoots?.(entry.article)||[];
      let scope=roots.find(root=>quote.id?DOM?.postURL?.(root)?.endsWith('/status/'+quote.id):Core.extractPostContext(root)?.text===quote.text);
      if(!scope&&quote.url){
        const link=Array.from(entry.article.querySelectorAll('a[href]')).find(anchor=>Core.canonicalPostUrl(anchor.getAttribute('href'))===quote.url);
        const candidate=link?.closest('[role="link"], article');
        if(candidate!==entry.article)scope=candidate;
      }
      presentation.quotedPost={id:quote.id,url:quote.url,text:quote.text,...historyPresentation(scope,quote)};
    }
    const context=Array.from(entry.article.querySelectorAll('[data-testid="socialContext"], [data-slot="social-context"]')).find(node=>!DOM?.owns||DOM.owns(node,entry.article));
    const socialLabel=context?[context.textContent,context.getAttribute('aria-label')].join(' '):'';
    if(context&&/(?:reposted|retweeted|转帖|转发|轉推|轉發|リポスト|リツイート|재게시|리트윗|reposte|republicó|repostou|repostet|retweetet|репост|ретвит|रीपोस्ट|रीट्वीट|أعاد(?:ت)? نشر|إعادة نشر)/i.test(socialLabel)){
      const link=Array.from(context.querySelectorAll('a[href]')).find(anchor=>{
        try{return /^\/[A-Za-z0-9_]{1,15}\/?$/.test(new URL(anchor.getAttribute('href'),location.href).pathname);}catch{return false;}
      });
      if(link)presentation.repostedBy={displayName:link.textContent.trim(),username:new URL(link.getAttribute('href'),location.href).pathname.replace(/^\/|\/$/g,'')};
    }
    const snapshot={...value,presentation},signature=JSON.stringify(presentation);
    if(entry.historySignature&&entry.historySignature!==signature&&entry.post.id===value.id)historySeen.delete(value.id);
    entry.historyPost=snapshot;entry.historySignature=signature;
  }
  function recordHistory() {
    if(xModalBlocked)return;
    // Record visibility independently of paid work, without polling writes for
    // stationary posts. A clear does not immediately re-add the current view.
    if(!historyLoaded||!historyEnabled||!settings.enabled||document.hidden||!supportedPage()){historySeen.clear();historyPending.clear();return;}
    if(pageRouteKey()!==lastPath)return;
    for(const [batchId,batch] of historyPending)if(Date.now()-batch.sentAt>=10000){historyPending.delete(batchId);for(const id of batch.ids)historySeen.delete(id);historyRetryAt=Date.now()+5000;}
    if(Date.now()<historyRetryAt)return;
    const displayed=new Map();
    for(const article of visible){const entry=entries.get(article);if(entry&&article.isConnected&&nativeEntryCurrent(entry)&&eligibility(article).eligible){
      if(!entry.historyPost)updateHistorySnapshot(entry,entry.post);
      displayed.set(entry.post.id,entry.historyPost||entry.post);
    }}
    for(const id of historySeen)if(!displayed.has(id))historySeen.delete(id);
    const unseen=[...displayed.values()].filter(item=>!historySeen.has(item.id));
    if(!unseen.length)return;
    if(!connected){if(workerSleeping)connect();return;}
    if(awaitingConfig)return;
    for(let index=0;index<unseen.length;index+=30){
      const posts=unseen.slice(index,index+30),batchId=crypto.randomUUID(),ids=posts.map(item=>item.id);
      historyPending.set(batchId,{ids,epoch:historyEpoch,sentAt:Date.now()});for(const id of ids)historySeen.add(id);
      if(!post({type:'HISTORY_VISIT',posts,historyEpoch,batchId})){historyPending.delete(batchId);for(const id of ids)historySeen.delete(id);historyRetryAt=Date.now()+5000;return;}
    }
  }
  function submit(entry,force,triggerKind=force?'recheck':'automatic',fromPostButton=false) {
    if(!nativeEntryCurrent(entry))return;
    if(['manual','recheck'].includes(triggerKind)&&!refreshRequestPost(entry))return;
    if(!Core.postTriggerAllowed(settings,triggerKind,entry.post,triggerPageURL()))return;
    const active=activePostRequest(entry);if(active){sharePostRequest(active,entry);return;}
    if(['manual','recheck','post-hover','button-hover'].includes(triggerKind)&&afterWake(entry,'analysis',()=>submit(entry,force,triggerKind,fromPostButton)))return;
    if(!settings.enabled||!connected||!providerReady||currentRailBounds().hidden)return;
    if(awaitingConfig)return;
    if([...requests.values()].some(r=>r.entry===entry&&r.task==='analysis'))return;
    if(force&&!clearComments(entry))return;
    // Cancelling a comment can synchronously invalidate the shared port.
    if(!connected||!providerReady)return;
    // A deliberate check takes precedence over a pending passive cache probe.
    forgetCacheLookup(entry);
    entry.analysisRetry=null;entry.keepRetryAnswer=false;
    const requestId=crypto.randomUUID();
    entry.pending=false;entry.since=0;queue.remove(entry.post.id);entry.status='queued';entry.phase='';entry.verificationBase='';entry.verificationStarted=false;entry.verificationStart=undefined;entry.result=null;entry.cached=false;entry.requestDiagnostics=undefined;setVerificationFailure(entry,null,false);status(entry,'status.queued');entry.ui.retry.hidden=true;
    if(force||!entry.ui.answer.textContent)renderAnswer(entry,'',true);
    renderSources(entry,[]);note(entry,'');entry.ui.diagnostics.hidden=true;entry.ui.diagnosticText.textContent='';
    requests.set(requestId,{...requestSnapshot(entry,requestId),force:force===true,triggerKind});
    entry.analysisUsage=null;captureUsage(entry,'analysis',{},requests.get(requestId),false,true);refreshUsage(entry);
    if(post({type:'ANALYZE',requestId,post:entry.post,force,triggerKind,pageUrl:triggerPageURL()})&&fromPostButton)completeTriggerGuide(triggerKind);
    scheduleLayout();
  }
  function clearComments(entry) {
    for(const [id,request] of requests)if(request.entry===entry&&request.task==='comments'){
      if(!post({type:'CANCEL',requestId:id}))return false;
      requests.delete(id);
    }
    entry.comments=[];entry.commentUsage=null;entry.commentRequestDiagnostics=undefined;entry.commentStatus='idle';entry.commentRetry=null;entry.commentError='';entry.copyStatusKey='';entry.ui.copyStatus.textContent='';refreshComments(entry);refreshVerificationFailure(entry);
    return true;
  }
  function generateComments(entry) {
    if(!nativeEntryCurrent(entry))return;
    if(!refreshRequestPost(entry))return;
    if(['queued','running','retry-wait'].includes(entry.commentStatus))return;
    if(collapsed||document.hidden||!supportedPage()||currentRailBounds().hidden||!entry.article.isConnected||!eligibility(entry.article).eligible)return;
    if(afterWake(entry,'comments',()=>generateComments(entry)))return;
    if(!connected||!providerReady||awaitingConfig)return;
    entry.commentRetry=null;
    const requestId=crypto.randomUUID(),request=requestSnapshot(entry,requestId,'comments');
    request.analysis={text:entry.latestText||'',verificationStatus:entry.result?.verificationStatus||'unverified',warning:entry.result?.warning||'',sources:entry.result?.sources||[]};
    const force=entry.commentStatus==='error'||entry.comments.length>0;
    request.force=force;
    entry.commentStatus='queued';entry.commentError='';entry.commentRequestDiagnostics=undefined;entry.copyStatusKey='';entry.ui.copyStatus.textContent='';requests.set(requestId,request);captureUsage(entry,'comments',{},request,false,true);refreshComments(entry);refreshVerificationFailure(entry);
    post({type:'GENERATE_COMMENTS',requestId,post:entry.post,analysis:request.analysis,force});scheduleLayout();
  }
  function refreshComments(entry) {
    const ui=entry.ui;if(!ui)return;
    const loading=['queued','running','retry-wait'].includes(entry.commentStatus);
    ui.generateComments.textContent=t(entry.commentStatus==='error'?'common.retryComments':'common.generateComments');
    ui.generateComments.hidden=!usableConnection()||entry.status==='unsupported';ui.generateComments.disabled=loading||!usableConnection()||wakeActions.has(wakeKey(entry,'comments'));
    ui.comments.setAttribute('aria-label',t('aria.comments'));ui.comments.setAttribute('aria-busy',String(loading));
    ui.commentHeading.textContent=t('common.comments');ui.commentHint.textContent=t('comments.copyHint');ui.commentHeading.hidden=ui.commentHint.hidden=!entry.comments.length;
    if(entry.copyStatusKey)ui.copyStatus.textContent=t(entry.copyStatusKey);
    ui.commentStatus.hidden=!loading&&entry.commentStatus!=='error';
    ui.commentStatus.textContent=loading?t(entry.commentStatus==='running'?'comments.loading':'comments.pending'):t(entry.commentError||'status.failed');
    ui.commentStatus.classList.toggle('shimmer',loading);
    for(const item of ui.comments.children){item.setAttribute('aria-label',t('common.copy')+': '+item.textContent);item.title=t('common.copy');}
    ui.comments.hidden=!entry.comments.length;
    refreshUsage(entry);refreshRetries(entry);
    // Locale changes update controls only; the suggested text remains in the
    // selected output language and keeps its own direction.
    if(ui.comments.children.length===entry.comments.length&&entry.comments.every((text,i)=>ui.comments.children[i].dataset.text===text))return;
    ui.comments.replaceChildren();
    for(const text of entry.comments){const button=node('button','comment-copy',text);button.dataset.text=text;button.setAttribute('dir','auto');button.setAttribute('aria-label',t('common.copy')+': '+text);button.title=t('common.copy');
      button.addEventListener('click',async()=>{try{await navigator.clipboard.writeText(text);entry.copyStatusKey='common.copied';}catch{entry.copyStatusKey='common.copyFailed';}ui.copyStatus.textContent=t(entry.copyStatusKey);});ui.comments.append(button);}
  }
  function tokenCount(value) {return Number.isSafeInteger(value)&&value>=0?value:null;}
  function safeModel(value) {return typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/.test(value)?value:'';}
  function usageFields(value) {
    const usage={};
    for(const key of ['total_tokens','input_tokens','output_tokens'])if(tokenCount(value?.[key])!==null)usage[key]=value[key];
    return usage;
  }
  function usageTotal(usage) {
    if(tokenCount(usage.total_tokens)!==null)return usage.total_tokens;
    return tokenCount(usage.input_tokens)!==null&&tokenCount(usage.output_tokens)!==null?tokenCount(usage.input_tokens+usage.output_tokens):null;
  }
  function captureUsage(entry,task,metadata,request,cached,replace=false) {
    const key=task==='comments'?'commentUsage':'analysisUsage',previous=replace?{}:entry[key]||{};
    const record={...previous,requestedModel:safeModel(request.apiModel),cached};
    if(replace||metadata.usage!==undefined)record.usage=usageFields(metadata.usage);
    if(replace||metadata.usageByStage!==undefined) {
      record.byStage={};
      for(const stage of ['url','inline','explain','verify','comments'])if(metadata.usageByStage?.[stage]&&typeof metadata.usageByStage[stage]==='object')record.byStage[stage]=usageFields(metadata.usageByStage[stage]);
    }
    if(replace||metadata.model!==undefined)record.model=safeModel(metadata.model);
    if(replace||metadata.modelByStage!==undefined) {
      record.models=[];
      for(const stage of ['url','inline','explain','verify','comments']){const model=safeModel(metadata.modelByStage?.[stage]);if(model&&!record.models.includes(model))record.models.push(model);}
    }
    if(typeof metadata.usageComplete==='boolean')record.complete=metadata.usageComplete;
    else if(replace)record.complete=undefined;
    entry[key]=record;
  }
  function refreshUsage(entry) {
    const label=entry.ui?.tokenUsage;if(!label)return;
    const records=[['analysis',entry.analysisUsage,entry.status],['comments',entry.commentUsage,entry.commentStatus]].filter(([,record])=>record);
    const formatter=new Intl.NumberFormat(uiLanguage),countText=count=>formatter.format(count);
    const lines=[t('usage.scope')];let total=0,known=false,incomplete=false,pending=false;
    for(const [task,record,state] of records) {
      const active=['queued','running','retry-wait'].includes(state);pending||=active;
      const stages=Object.values(record.byStage||{}),values=stages.length?stages:[record.usage||{}];
      const totals=values.map(usageTotal),available=totals.filter(value=>value!==null);
      const subtotal=tokenCount(available.reduce((sum,value)=>sum+value,0));
      const complete=record.complete!==false&&available.length===values.length&&subtotal!==null&&!active;
      if(available.length&&subtotal!==null){known=true;total+=subtotal;}
      incomplete||=!complete;
      lines.push(t(task==='analysis'?'usage.analysis':'usage.comments')+': '+(available.length&&subtotal!==null?t(complete?'usage.total':'usage.known',{count:countText(subtotal)}):t(active?'usage.pending':'usage.unavailable')));
      const models=[...new Set([record.model,...record.models||[]].filter(Boolean))];
      if(models.length)lines.push(t('usage.model',{model:models.join(', ')}));
      else {lines.push(t('usage.unknownModel'));if(record.requestedModel)lines.push(t('usage.requested',{model:record.requestedModel}));}
      for(const [field,key] of [['input_tokens','usage.input'],['output_tokens','usage.output']]) {
        const counts=values.map(value=>tokenCount(value[field]));
        if(counts.every(value=>value!==null)){const sum=counts.reduce((a,b)=>a+b,0);if(tokenCount(sum)!==null)lines.push(t(key,{count:countText(sum)}));}
      }
      if(record.cached)lines.push(t('usage.cached'));
    }
    label.hidden=!entry.latestText&&!entry.comments.length&&!known;
    // Completed provenance belongs with the usage details rather than a
    // repeated heading. Keep progress, onboarding and incomplete/error states
    // visible even when the row also owns a reported token subtotal.
    const completedMetadata=entry.status==='done'&&['status.searched','status.unverified'].includes(entry.statusKey);
    entry.ui.status.hidden=completedMetadata&&!label.hidden;
    if(completedMetadata)lines.push(t(entry.statusKey));
    const text=known&&tokenCount(total)!==null?t(incomplete?'usage.known':'usage.total',{count:countText(total)}):t(pending?'usage.pending':'usage.unavailable');
    if(label.textContent!==text)label.textContent=text;
    if(incomplete&&known)lines.push(t('usage.partial'));
    const title=lines.join('\n'),aria=text+'\n'+title;
    if(label.title!==title)label.title=title;
    if(label.getAttribute('aria-label')!==aria)label.setAttribute('aria-label',aria);
  }
  function node(tag,className,text){const e=document.createElement(tag);if(className)e.className=className;if(text)e.textContent=text;return e;}
  function chevron(direction){
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
    svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');svg.setAttribute('focusable','false');
    path.setAttribute('d',direction==='left'?'M15 5l-7 7 7 7':direction==='right'?'M9 5l7 7-7 7':'M5 9l7 7 7-7');
    path.setAttribute('fill','none');path.setAttribute('stroke','currentColor');path.setAttribute('stroke-width','2');path.setAttribute('stroke-linecap','round');path.setAttribute('stroke-linejoin','round');svg.append(path);return svg;
  }
  function gear(){
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
    svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');svg.setAttribute('focusable','false');
    const points=Array.from({length:48},(_,index)=>{const angle=(index/48)*Math.PI*2-Math.PI/2,radius=[7.2,7.2,9.2,9.2,7.2,7.2][index%6];return `${(12+Math.cos(angle)*radius).toFixed(2)} ${(12+Math.sin(angle)*radius).toFixed(2)}`;});
    path.setAttribute('d','M'+points.join('L')+'Z M15.2 12a3.2 3.2 0 1 1-6.4 0 3.2 3.2 0 0 1 6.4 0');
    path.setAttribute('fill','none');path.setAttribute('stroke','currentColor');path.setAttribute('stroke-width','1.6');path.setAttribute('stroke-linecap','round');path.setAttribute('stroke-linejoin','round');svg.append(path);return svg;
  }
  function waitingIndicator(className='thinking') {
    const indicator=node('div',className),dots=node('span','dots'),label=node('span');dots.setAttribute('aria-hidden','true');
    for(let index=0;index<9;index++){const dot=node('span','dot');dot.style.setProperty('--dot',index);dots.append(dot);}
    indicator.append(dots,label);indicator.hidden=true;return {indicator,label};
  }
  function createCard(entry) {
    const card=document.createElement('grok-first-card'),shadow=card.attachShadow({mode:'open'});
    card.tabIndex=0;
    const css=node('style');css.textContent=`
      :host{all:initial;font-family:var(--gf-font,system-ui);color:var(--gf-fg,#e7e9ea);font-size:var(--gf-size,15px);line-height:var(--gf-leading,1.4);cursor:auto;color-scheme:var(--gf-scheme,dark);}
      :host([hidden]){display:none!important;}:host(:focus-visible){outline:2px solid var(--gf-accent,#1d9bf0);outline-offset:-2px;}*{box-sizing:border-box;min-width:0;}.card{position:absolute;left:0;right:0;max-width:100%;overflow-x:hidden;overflow-y:auto;scrollbar-width:thin;scrollbar-color:var(--gf-muted,#71767b) var(--gf-bg,#000);background:var(--gf-bg,#000);padding:12px 16px;}
      button{font:inherit;color:var(--gf-accent,#1d9bf0);border:0;background:transparent;cursor:pointer;padding:2px 0}button:hover{text-decoration:underline;}button:disabled{color:var(--gf-muted,#71767b);cursor:default;text-decoration:none}button:focus-visible,a:focus-visible{outline:2px solid var(--gf-accent,#1d9bf0);outline-offset:2px}
      .status{color:var(--gf-muted,#71767b);font-size:12px;margin-bottom:10px;overflow-wrap:anywhere}.status[hidden]{display:none}.answer{white-space:normal;overflow-wrap:anywhere;}
      .status-settings{font:inherit;padding:0;vertical-align:baseline}
      .answer p{margin:0 0 12px}.answer h1,.answer h2,.answer h3,.answer h4,.answer h5,.answer h6{font-size:1em;font-weight:700;line-height:1.4;margin:16px 0 8px}.answer h1{font-size:1.15em}.answer h2{font-size:1.08em}.answer>:first-child{margin-top:0}.answer>:last-child{margin-bottom:0}
      .answer ul,.answer ol{margin:8px 0 12px;padding-inline-start:24px}.answer li{margin:4px 0}.answer li>p{margin:4px 0}.answer li>ul,.answer li>ol{margin:4px 0}.answer blockquote{margin:12px 0;padding-inline-start:12px;border-inline-start:2px solid var(--gf-border,#2f3336);color:var(--gf-muted,#71767b)}.answer blockquote>:last-child{margin-bottom:0}
      .answer code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.9em;white-space:pre-wrap;overflow-wrap:anywhere;background:rgba(127,127,127,.13);padding:1px 4px}.answer pre{max-width:100%;margin:12px 0;padding:10px;border:1px solid var(--gf-border,#2f3336);white-space:pre-wrap;overflow-wrap:anywhere}.answer pre code{display:block;font-size:.85em;background:transparent;padding:0;white-space:pre-wrap;overflow-wrap:anywhere}.answer hr{border:0;border-top:1px solid var(--gf-border,#2f3336);margin:16px 0}
      .answer .analysis-section>:first-child{margin-top:0}.answer .analysis-section>:last-child{margin-bottom:0}.answer .analysis-divider{margin:16px 0}.answer .analysis-divider[hidden],.answer .verification-answer[hidden]{display:none}
      .answer table{width:100%;max-width:100%;table-layout:fixed;border-collapse:collapse;font-size:.9em;margin:12px 0}.answer th,.answer td{border:1px solid var(--gf-border,#2f3336);padding:6px;text-align:start;vertical-align:top;overflow-wrap:anywhere;word-break:break-word}.answer th{font-weight:700}.answer .md-align-left{text-align:left}.answer .md-align-center{text-align:center}.answer .md-align-right{text-align:right}.answer .markdown-literal{white-space:pre-wrap}
      a{color:var(--gf-accent,#1d9bf0);text-decoration:none;overflow-wrap:anywhere;word-break:break-word;}a:hover{text-decoration:underline}.sources{font-size:13px;display:grid;grid-template-columns:minmax(0,1fr);gap:4px;margin-top:12px}.sources:empty{display:none}.note{color:var(--gf-muted,#71767b);font-size:12px;margin-top:12px;overflow-wrap:anywhere;}.note:empty{display:none}
      .usage-help{display:flex;flex-wrap:wrap;gap:6px 12px;margin-top:10px;font-size:13px}.usage-help[hidden]{display:none}
      .actions{display:none;flex-wrap:wrap;gap:12px;margin-top:12px;font-size:13px}.actions:has(button:not([hidden])){display:flex}.actions button[hidden]{display:none}
      .retry-status{color:var(--gf-muted,#71767b);font-size:12px;overflow-wrap:anywhere;margin-top:10px}.retry-status[hidden]{display:none}
      .thinking{display:flex;align-items:center;gap:10px;color:var(--gf-muted,#71767b);font-size:13px;margin:12px 0}.thinking[hidden]{display:none}.dots{display:grid;grid-template-columns:repeat(3,3px);gap:3px;flex:none}.dot{width:3px;height:3px;background:currentColor;border-radius:50%;animation:gf-dot 1.2s ease-in-out infinite;animation-delay:calc(var(--dot)*.09s)}
      .shimmer{background-image:linear-gradient(to right,#64696d 0%,#b6b9bc 20%,#595d62 40%,#64696d 100%);background-size:9em 100%;background-clip:text;-webkit-background-clip:text;color:transparent;animation:gf-shimmer .7s linear infinite}
      @keyframes gf-shimmer{0%{background-position-x:-2em}100%{background-position-x:7em}}@keyframes gf-dot{0%,100%{opacity:.28}50%{opacity:1}}
      .comments{display:grid;gap:0;margin-top:12px;border-top:1px solid var(--gf-border,#2f3336)}.comments[hidden],.comment-status[hidden]{display:none}.comments .comment-copy{display:block;width:100%;padding:10px 0;text-align:start;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--gf-fg,#e7e9ea);font-size:14px;border-bottom:1px solid var(--gf-border,#2f3336)}.comments .comment-copy:hover{background:rgba(127,127,127,.1);text-decoration:none}.comment-heading{font-size:13px;font-weight:700;margin-top:16px}.comment-hint{font-size:12px;color:var(--gf-muted,#71767b);margin-top:4px}.comment-heading[hidden],.comment-hint[hidden]{display:none}.comment-status,.copy-status{font-size:12px;color:var(--gf-muted,#71767b);overflow-wrap:anywhere;margin-top:10px}.copy-status:empty{display:none}
      @media(prefers-reduced-motion:reduce){.dot{animation:none;opacity:.7}.shimmer{animation:none;background:none;color:var(--gf-muted,#71767b)}}
      .diagnostics{font-size:12px;color:var(--gf-muted,#71767b);margin-top:12px}.diagnostics[hidden]{display:none}.diagnostics summary{cursor:pointer}.diagnostics pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}
      .token-usage{display:block;color:var(--gf-muted,#71767b);font-size:12px;margin-bottom:10px;overflow-wrap:anywhere;cursor:help}.token-usage[hidden]{display:none}.token-usage:focus-visible{outline:2px solid var(--gf-accent,#1d9bf0);outline-offset:2px}
    `;
    const box=node('section','card');box.setAttribute('aria-label',t('aria.result'));
    const status=node('div','status'),answer=node('div','answer'),sources=node('div','sources'),note=node('div','note'),actions=node('div','actions');status.setAttribute('role','status');
    answer.setAttribute('dir','auto');
    const explanationAnswer=node('div','analysis-section explanation-answer'),verificationAnswer=node('div','analysis-section verification-answer'),analysisDivider=node('hr','analysis-divider');analysisDivider.hidden=true;
    const {indicator:thinking,label:thinkingLabel}=waitingIndicator();
    const {indicator:verificationThinking,label:verificationThinkingLabel}=waitingIndicator('thinking verification-thinking');
    verificationThinkingLabel.classList.add('shimmer');
    const usageHelp=node('div','usage-help');usageHelp.hidden=true;
    const diagnostics=node('details','diagnostics'),diagnosticText=node('pre'),diagnosticLabel=node('summary','',t('common.diagnostics'));diagnostics.hidden=true;diagnostics.append(diagnosticLabel,diagnosticText);
    const retry=node('button','retry',t('common.retry'));retry.hidden=true;retry.addEventListener('click',()=>{if(retry.disabled||[...requests.values()].some(r=>r.entry===entry&&r.task==='analysis'))return;for(const pending of allEntries())if(pending.status==='new')refreshCard(pending);submit(entry,true);});
    const generateButton=node('button','generate-comments',t('common.generateComments'));generateButton.addEventListener('click',()=>generateComments(entry));
    const comments=node('div','comments'),commentStatus=node('div','comment-status'),copyStatus=node('div','copy-status');commentStatus.hidden=true;comments.hidden=true;commentStatus.setAttribute('role','status');copyStatus.setAttribute('role','status');
    const commentHeading=node('div','comment-heading'),commentHint=node('div','comment-hint');commentHeading.hidden=commentHint.hidden=true;
    const retryStatus=node('div','retry-status analysis-retry-status'),commentRetryStatus=node('div','retry-status comment-retry-status');
    for(const label of [retryStatus,commentRetryStatus]){label.hidden=true;label.setAttribute('role','status');label.setAttribute('aria-live','polite');}
    const tokenUsage=node('span','token-usage');tokenUsage.hidden=true;tokenUsage.tabIndex=0;
    actions.append(retry,generateButton);box.append(tokenUsage,status,thinking,answer,verificationThinking,sources,note,usageHelp,diagnostics,retryStatus,actions,commentStatus,commentRetryStatus,commentHeading,commentHint,comments,copyStatus);shadow.append(css,box);
    // Card controls belong to the overlay, separate from X's navigation handlers.
    for(const type of ['click','pointerdown','keydown'])card.addEventListener(type,event=>event.stopPropagation());
    card.addEventListener('scroll',scheduleLayout,{passive:true});
    return {card,ui:{box,status,thinking,thinkingLabel,verificationThinking,verificationThinkingLabel,answer,explanationAnswer,verificationAnswer,analysisDivider,sources,note,usageHelp,retry,retryStatus,commentRetryStatus,generateComments:generateButton,comments,commentStatus,commentHeading,commentHint,copyStatus,diagnostics,diagnosticLabel,diagnosticText,tokenUsage}};
  }
  function validVerificationBoundary(text,start) {
    return typeof text==='string'&&Number.isSafeInteger(start)&&start>2&&start<=text.length&&text.slice(start-2,start)==='\n\n'&&Boolean(text.slice(0,start-2).trim());
  }
  function renderAnswerContent(entry) {
    const text=entry.latestText,ui=entry.ui;
    const verifying=['queued','running','retry-wait'].includes(entry.status)&&['verification_queued','verify','verification'].includes(entry.phase);
    let start=validVerificationBoundary(text,entry.verificationStart)?entry.verificationStart:undefined;
    // The live stage snapshot also supports an older background worker during
    // reload. Cached text without metadata is never split by guessed headings.
    const base=entry.verificationBase;
    if(start===undefined&&base?.trim()&&text.startsWith(base+'\n\n'))start=base.length+2;
    const pending=start===undefined&&verifying&&base?.trim()&&text===base;
    const explanation=start===undefined?text:text.slice(0,start-2),check=start===undefined?'':text.slice(start);
    if(explanation.trim()&&(pending||(start!==undefined&&(check.trim()||verifying)))) {
      if(!entry.answerSplit)ui.answer.replaceChildren(ui.explanationAnswer,ui.analysisDivider,ui.verificationAnswer);
      entry.answerSplit=true;
      // Once explanation is complete, retain its DOM while verification streams.
      if(entry.explanationRendered!==explanation){renderText(ui.explanationAnswer,explanation);entry.explanationRendered=explanation;}
      if(entry.verificationRendered!==check){renderText(ui.verificationAnswer,check);entry.verificationRendered=check;}
      ui.verificationAnswer.hidden=!check.trim();
    } else {
      entry.answerSplit=false;entry.explanationRendered=entry.verificationRendered=undefined;
      renderText(ui.answer,text);
    }
    syncLoading(entry);
  }
  function renderAnswer(entry,text,immediate=false) {
    entry.latestText=typeof text==='string'?text:'';
    if(!entry.latestText){entry.verificationStart=undefined;entry.verificationBase='';}
    syncLoading(entry);
    if(immediate){if(entry.answerFrame!==undefined)cancelAnimationFrame(entry.answerFrame);entry.answerFrame=undefined;renderAnswerContent(entry);renderSources(entry);return;}
    if(entry.answerFrame!==undefined)return;
    entry.answerFrame=requestAnimationFrame(()=>{entry.answerFrame=undefined;if(!entry.card.isConnected)return;renderAnswerContent(entry);renderSources(entry);scheduleLayout();});
  }
  function renderText(target,text) {
    GrokFirstMarkdown.render(target,text);
  }
  function sourceUrl(value) {
    try {const url=new URL(value);return /^https?:$/.test(url.protocol)&&!url.username&&!url.password?url:null;}catch{return null;}
  }
  function sourceLabel(source,url) {
    const title=typeof source.title==='string'?source.title.trim():'';
    const numbered=/^[\s\[\](){}【】#.*]*\d+[\s\[\](){}【】#.*]*$/.test(title);
    if(title&&!numbered&&!sourceUrl(title))return title.slice(0,200);
    // Never invent a publication title or fetch a page just to label a link.
    let path=url.pathname==='/'?'':url.pathname;
    try {path=decodeURIComponent(path);}catch{}
    return (url.hostname+path+url.search+url.hash).slice(0,200);
  }
  function renderSources(entry,sources) {
    if(sources!==undefined)entry.sourceList=Array.isArray(sources)?sources:[];
    const target=entry.ui.sources;target.replaceChildren();
    const seen=new Set(Array.from(entry.ui.answer.querySelectorAll('a')).map(link=>sourceUrl(link.href)?.href).filter(Boolean));
    let count=0;
    for(const source of entry.sourceList||[]) {
      const url=sourceUrl(source?.url);if(!url||seen.has(url.href))continue;
      seen.add(url.href);
      const link=node('a','',sourceLabel(source,url));link.href=url.href;link.title=url.href;link.target='_blank';link.rel='noopener noreferrer';target.append(link);
      if(++count===12)break;
    }
  }
})();
