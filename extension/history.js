(function(root,factory) {
  'use strict';
  const commonJS = typeof module==='object'&&module.exports;
  const api = factory(commonJS?require('./feed-core.js'):root.XGrokCore,commonJS?require('./history-store.js'):root.SuperXHistoryStore);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    root.SuperXHistoryUI = api;
    if (root.document && root.chrome?.runtime) api.create({environment:root}).start();
  }
})(globalThis,function(Core,HistoryStore) {
  'use strict';
  const TTL = 24 * 60 * 60 * 1000;
  const PAGE_SIZE = 100;
  const searchIndexes = new WeakMap(),displaySignatures = new WeakMap();
  function safePostUrl(value) {
    if (typeof value !== 'string' || value.length > 2048) return null;
    try {
      const url = new URL(value);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || !/^(?:www\.)?(?:x\.com|twitter\.com)$/i.test(url.hostname)) return null;
      const match = url.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)(?:\/|$)/) || url.pathname.match(/^\/i\/web\/status\/(\d+)(?:\/|$)/);
      if (!match) return null;
      return match.length === 2 ? `https://x.com/i/web/status/${match[1]}` : `https://x.com/${match[1].toLowerCase()}/status/${match[2]}`;
    } catch { return null; }
  }
  function safeSourceUrl(value) {
    try { const url = new URL(value); return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null; } catch { return null; }
  }
  function boundedText(value,limit) { return typeof value === 'string' ? value.slice(0,limit) : ''; }
  function safeUsage(value) {
    if (!value || typeof value !== 'object') return undefined;
    const usage = {};
    for (const key of ['total_tokens','input_tokens','output_tokens']) if (Number.isSafeInteger(value[key]) && value[key] >= 0) usage[key] = value[key];
    return Object.keys(usage).length ? usage : undefined;
  }
  function searchIndex(entry) {
    if (!searchIndexes.has(entry)) {
      const view = entry.presentation,quote = view?.quotedPost;
      searchIndexes.set(entry,[entry.text,entry.author,entry.url,view?.displayName,view?.username,view?.repostedBy?.displayName,view?.repostedBy?.username,
        quote?.text,quote?.displayName,quote?.username,quote?.url,...(view?.media || []).map(media => media.alt),...(quote?.media || []).map(media => media.alt),
        entry.analysis?.text,...(entry.comments || [])].join('\n').normalize('NFKC').toLocaleLowerCase());
    }
    return searchIndexes.get(entry);
  }
  function displaySignature(entry) {
    if (!displaySignatures.has(entry)) {
      const analysis = entry.analysis;
      displaySignatures.set(entry,JSON.stringify([entry.author,entry.url,entry.text,entry.presentation,entry.comments,
        analysis && [analysis.text,analysis.sources,analysis.verificationStatus,analysis.verificationStart,analysis.model,analysis.usageComplete,
          analysis.usage?.total_tokens,analysis.usage?.input_tokens,analysis.usage?.output_tokens]]));
    }
    return displaySignatures.get(entry);
  }
  function filterEntries(entries,query,now,ttl = TTL) {
    const needle = String(query || '').trim().normalize('NFKC').toLocaleLowerCase();
    return entries.filter(entry => Number.isFinite(entry.lastViewedAt) && entry.lastViewedAt > now - ttl && entry.lastViewedAt <= now + 60000)
      .filter(entry => !needle || searchIndex(entry).includes(needle))
      .sort((a,b) => b.lastViewedAt - a.lastViewedAt);
  }
  function normalizeEntries(entries) {
    const seen = new Set();
    return entries.slice(0,1000).flatMap(value => {
      const id = boundedText(value?.id,128),url = safePostUrl(value?.url);
      if (!id || !url || seen.has(id) || !Number.isFinite(value?.lastViewedAt)) return [];
      seen.add(id);
      const analysis = value.analysis && typeof value.analysis === 'object' ? {
        text:boundedText(value.analysis.text,30000),
        sources:Array.isArray(value.analysis.sources) ? value.analysis.sources.slice(0,30).flatMap(source => {
          const sourceUrl = safeSourceUrl(source?.url);
          return sourceUrl ? [{url:sourceUrl,title:boundedText(source.title,300)}] : [];
        }) : [],
        verificationStatus:boundedText(value.analysis.verificationStatus,40),
        verificationStart:Number.isSafeInteger(value.analysis.verificationStart) ? value.analysis.verificationStart : undefined,
        model:boundedText(value.analysis.model,160),
        usage:safeUsage(value.analysis.usage),
        usageComplete:value.analysis.usageComplete === true,
      } : null;
      if(analysis) {
        const output=Core.readerOutput(analysis.text,{final:true});
        analysis.text=output.text;
        if(output.kind!=='content') {
          analysis.sources=[];analysis.verificationStart=undefined;
          analysis.verificationStatus='incomplete';
        }
      }
      const presentation = HistoryStore.cleanPresentation(value.presentation);
      return [{id,url,author:boundedText(value.author,300),text:boundedText(value.text,12000),lastViewedAt:value.lastViewedAt,presentation,analysis,
        comments:Array.isArray(value.comments) ? value.comments.slice(0,3).map(comment => boundedText(comment,2000)).filter(Boolean) : []}];
    });
  }
  function create({environment = globalThis,document = environment.document,chrome = environment.chrome,core = environment.XGrokCore,ui = environment.GrokFirstUI,markdown = environment.GrokFirstMarkdown,now = () => Date.now()} = {}) {
    const $ = id => document.getElementById(id);
    let entries = [],enabled = true,ttl = TTL,loaded = false,loading = false,busy = false,requestRevision = 0,localeRevision = 0,settingsRevision = 0;
    let settings = core.normalizeSettings(core.DEFAULT_SETTINGS),automaticLanguage = ui.browserLanguage(environment),language = automaticLanguage;
    let status = null,expiryTimer = null,notificationTimer = null,refreshQueued = false,visibleLimit = PAGE_SIZE,listRenderPending = false;
    const expanded = new Set(),expandedText = new Set(),rows = new Map(),timeFormatters = new Map(),numberFormatters = new Map();
    let imageViewer = null;
    const t = (key,vars) => ui.t(key,language,vars);
    function element(tag,className,text) { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; }
    function link(url,text) { const node = element('a','',text); node.href = url; node.target = '_blank'; node.rel = 'noopener noreferrer'; return node; }
    function setStatus(key,error = false) { status = key ? {key,error} : null; }
    function setText(node,text) {if (node.textContent !== text) node.textContent = text;}
    function formatTime(value) {
      try {if (!timeFormatters.has(language)) timeFormatters.set(language,new Intl.DateTimeFormat(language,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}));return timeFormatters.get(language).format(new Date(value));} catch {return t('history.invalidDate');}
    }
    function totalTokens(value) {
      if (Number.isSafeInteger(value?.total_tokens) && value.total_tokens >= 0) return value.total_tokens;
      if (Number.isSafeInteger(value?.input_tokens) && value.input_tokens >= 0 && Number.isSafeInteger(value?.output_tokens) && value.output_tokens >= 0 && Number.isSafeInteger(value.input_tokens + value.output_tokens)) return value.input_tokens + value.output_tokens;
      return null;
    }
    function number(value) {try {if (!numberFormatters.has(language)) numberFormatters.set(language,new Intl.NumberFormat(language));return numberFormatters.get(language).format(value);} catch {return String(value);}}
    function authorIdentity(entry,view = entry.presentation) {
      const pathName = new URL(entry.url).pathname.split('/')[1];
      const username = view?.username || (/^[A-Za-z0-9_]{1,15}$/.test(pathName) && pathName !== 'i' ? pathName : '');
      const legacyName = entry.author?.replace(/\s*[·•]?\s*@[A-Za-z0-9_]{1,15}\s*$/,'').trim();
      return {username,name:view?.displayName || legacyName || username || entry.author || entry.id};
    }
    function avatar(name,url) {
      const wrapper = element('span','entry-avatar');
      const fallback = element('span','entry-avatar-fallback',Array.from(name || '?')[0]);fallback.setAttribute('aria-hidden','true');
      if (url) {
        const image = element('img','entry-avatar-image');image.alt = '';image.loading = 'lazy';image.decoding = 'async';image.referrerPolicy = 'no-referrer';
        image.addEventListener('error',() => {image.hidden = true;});image.src = url;wrapper.append(image);
      }
      wrapper.append(fallback);return wrapper;
    }
    function postText(text,key,row) {
      const wrapper = element('div','entry-text-wrap'),paragraph = element('p','entry-text',text);wrapper.append(paragraph);
      if (text.length > 280 || text.split('\n').length > 6) {
        const button = element('button','text-button entry-expand');button.type = 'button';
        const update = () => {const open = expandedText.has(key);paragraph.className = 'entry-text' + (open ? '' : ' entry-text-collapsed');button.textContent = t(open ? 'history.hideText' : 'history.showText');button.setAttribute('aria-expanded',String(open));};
        button.addEventListener('click',() => {if (expandedText.has(key)) expandedText.delete(key);else expandedText.add(key);update();});
        row.textUpdates.push(update);update();wrapper.append(button);
      }
      return wrapper;
    }
    function updateImageViewer() {
      if (!imageViewer) return;
      const {items,index} = imageViewer,item = items[index];
      const image = $('history-image-preview');
      image.alt = item.alt || t('history.openImage',{index:index+1,count:items.length});
      if (image.getAttribute('src') !== item.previewUrl) {image.hidden = false;$('history-image-failed').hidden = true;image.src = item.previewUrl;}
      $('history-image-dialog').setAttribute('aria-label',t('history.openImage',{index:index+1,count:items.length}));
      $('history-image-label').textContent = image.alt;
      $('history-image-position').textContent = t('history.imagePosition',{index:index+1,count:items.length});
      $('history-image-previous').disabled = index === 0;$('history-image-next').disabled = index === items.length-1;
    }
    function closeImageViewer() {
      const dialog = $('history-image-dialog');
      if (dialog?.open) dialog.close();
      imageViewer = null;
      $('history-image-preview')?.removeAttribute('src');
    }
    function openImageViewer(items,index,entryId) {
      const dialog = $('history-image-dialog');if (!dialog || typeof dialog.showModal !== 'function') return;
      imageViewer = {items,index,entryId};updateImageViewer();if (!dialog.open) dialog.showModal();
    }
    function mediaGrid(items,url,row,entryId) {
      if (!items?.length) return null;
      const grid = element('div','entry-media');grid.dataset.count = String(items.length);
      if (items.length === 1 && items[0].width && items[0].height) grid.style.setProperty('aspect-ratio',`${items[0].width} / ${items[0].height}`);
      const photos = items.filter(item => item.type === 'image');
      for (const item of items) {
        const video = item.type === 'video';
        const tile = video ? link(url,'') : element('button','');tile.className = 'entry-media-item';tile.dataset.kind = item.type;
        if (!video) {tile.type = 'button';tile.addEventListener('click',() => openImageViewer(photos,photos.indexOf(item),entryId));}
        const label = () => tile.setAttribute('aria-label',t(video ? 'history.openVideo' : 'history.openImage',{index:photos.indexOf(item)+1,count:photos.length}));
        row.textUpdates.push(label);label();
        const image = element('img','entry-media-image');image.alt = item.alt || '';image.loading = 'lazy';image.decoding = 'async';image.referrerPolicy = 'no-referrer';
        if (item.width && item.height) {image.width = item.width;image.height = item.height;}
        const failed = element('span','entry-media-fallback',t('history.imageUnavailable'));failed.hidden = true;
        image.addEventListener('error',() => {image.hidden = true;failed.hidden = false;tile.classList.add('is-unavailable');});
        row.textUpdates.push(() => setText(failed,t('history.imageUnavailable')));
        image.src = item.previewUrl;tile.append(image,failed);
        if (video) {
          const play = element('span','entry-video-play');play.setAttribute('aria-hidden','true');tile.append(play);
          if (Number.isFinite(item.durationSeconds)) {const seconds = Math.round(item.durationSeconds);tile.append(element('span','entry-media-duration',`${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`));}
        }
        grid.append(tile);
      }
      return grid;
    }
    function quotedPost(quote,row,entry) {
      if (!quote) return null;
      const card = element('div','entry-quote');
      const header = quote.url ? link(quote.url,'') : element('div','');header.className = 'entry-quote-header';
      const name = quote.displayName || quote.username || (quote.url ? new URL(quote.url).pathname.split('/')[1] : '');
      header.append(avatar(name,quote.avatarUrl),element('span','entry-author',name));
      if (quote.username) header.append(element('span','entry-handle','@'+quote.username));
      if (quote.postedAt) {
        const time = element('time','entry-time');time.dateTime = quote.postedAt;
        const update = () => {setText(time,formatTime(Date.parse(quote.postedAt)));time.title = t('history.postedAt',{time:formatTime(Date.parse(quote.postedAt))});};
        row.textUpdates.push(update);update();header.append(time);
      }
      if (quote.url) {const label = () => header.setAttribute('aria-label',t('history.openQuote')+' · '+name);row.textUpdates.push(label);label();}
      card.append(header);
      if (quote.text) {const text = postText(quote.text,entry.id+':quote',row);text.className += ' entry-quote-text';card.append(text);}
      const media = mediaGrid(quote.media,quote.url || entry.url,row,entry.id);if (media) card.append(media);
      return card;
    }
    function renderAnswer(target,entry) {
      target.replaceChildren();
      const analysis = entry.analysis;
      const labels = {entry,copyButtons:[]};
      if (analysis?.text) {
        const metadata = element('p','answer-meta');
        const tokens = totalTokens(analysis.usage);
        if (tokens !== null) {labels.tokens = element('span','',t('history.tokens',{count:number(tokens) + (analysis.usageComplete ? '' : '+')}));metadata.append(labels.tokens);}
        if (analysis.model) {labels.model = element('span','',t('history.model',{model:analysis.model}));metadata.append(labels.model);}
        if (metadata.childNodes.length) target.append(metadata);
        if (['incomplete','failed'].includes(analysis.verificationStatus)) {labels.warning = element('p','answer-warning',t('history.previousAnswer'));target.append(labels.warning);}
        const boundary = analysis.verificationStart;
        const explanation = element('div','answer-markdown');
        if (Number.isInteger(boundary) && boundary > 0 && boundary < analysis.text.length) {
          markdown.render(explanation,analysis.text.slice(0,boundary));target.append(explanation);
          const separator = element('hr','fact-check-divider');target.append(separator);
          const factCheck = element('div','answer-markdown');markdown.render(factCheck,analysis.text.slice(boundary));target.append(factCheck);
        } else { markdown.render(explanation,analysis.text);target.append(explanation); }
        const unused = analysis.sources.filter(source => !analysis.text.includes(source.url));
        if (unused.length) {
          const sources = element('div','answer-sources');
          for (const source of unused) sources.append(link(source.url,source.title && !/^\d+$/.test(source.title.trim()) ? source.title : new URL(source.url).hostname));
          target.append(sources);
        }
      }
      if (entry.comments.length) {
        labels.commentsHeading = element('h3','comments-heading',t('history.comments'));target.append(labels.commentsHeading);
        for (const comment of entry.comments) {
          const button = element('button','comment-copy',comment);button.type = 'button';button.title = t('history.copy');
          button.addEventListener('click',async () => {
            try { if (!environment.navigator?.clipboard?.writeText) throw new Error('Clipboard unavailable'); await environment.navigator.clipboard.writeText(comment);setStatus('history.copied'); }
            catch { setStatus('history.copyError',true); }
            renderStatus();
          });target.append(button);labels.copyButtons.push(button);
        }
      }
      return labels;
    }
    function buildRow(entry) {
      const article = element('article','history-entry');article.dataset.entryId = entry.id;
      const row = {node:article,signature:displaySignature(entry),entry,textUpdates:[]};
      const view = entry.presentation,identity = authorIdentity(entry);
      if (view?.repostedBy) {
        const repost = element('div','entry-repost'),name = view.repostedBy.displayName || '@'+view.repostedBy.username;
        const label = () => setText(repost,t('history.repostedBy',{name}));row.textUpdates.push(label);label();article.append(repost);
      }
      const layout = element('div','entry-layout'),content = element('div','entry-content');layout.append(avatar(identity.name,view?.avatarUrl),content);article.append(layout);
      const header = element('div','entry-header');
      const author = identity.username ? link('https://x.com/'+identity.username,identity.name) : element('span','',identity.name);author.className = 'entry-author';header.append(author);
      if (identity.username) header.append(element('span','entry-handle','@'+identity.username));
      const time = element('time','entry-time');row.time = time;header.append(time);content.append(header);
      if (entry.text) content.append(postText(entry.text,entry.id,row));
      const media = mediaGrid(view?.media,entry.url,row,entry.id);if (media) content.append(media);
      const quote = quotedPost(view?.quotedPost,row,entry);if (quote) content.append(quote);
      const actions = element('div','entry-actions');row.open = link(entry.url,t('history.open'));actions.append(row.open);
      const remove = element('button','text-button',t('history.delete'));remove.type = 'button';remove.disabled = busy;remove.dataset.action = 'delete';
      row.remove = remove;
      remove.setAttribute('aria-label',t('history.delete') + ' · ' + (entry.author || entry.id));
      remove.addEventListener('click',() => mutate({type:'DELETE_HISTORY',id:entry.id},'history.deleted','history.deleteError'));actions.append(remove);content.append(actions);
      if (entry.analysis?.text || entry.comments.length) {
        const details = element('details','answer-details'),summary = element('summary','',t(expanded.has(entry.id) ? 'history.hideAnswer' : 'history.showAnswer')),body = element('div','answer-body');
        row.details = details;row.summary = summary;row.body = body;
        details.open = expanded.has(entry.id);details.append(summary,body);if (details.open) row.answerLabels = renderAnswer(body,entry);
        details.addEventListener('toggle',() => {
          // A toggle is queued by the browser, including when restoring an
          // open details element. Ignore a removed row and do not rebuild an
          // already rendered answer: selection and copy focus stay intact.
          if (rows.get(entry.id) !== row) return;
          if (details.open) { expanded.add(entry.id);if (!row.answerLabels) row.answerLabels = renderAnswer(body,entry); }
          else { expanded.delete(entry.id);body.replaceChildren();row.answerLabels = null; }
          summary.textContent = t(details.open ? 'history.hideAnswer' : 'history.showAnswer');
        });content.append(details);
      } else {row.noAnalysis = element('p','help',t(['incomplete','failed'].includes(entry.analysis?.verificationStatus)?'status.incomplete':'history.noAnalysis'));content.append(row.noAnalysis);}
      return row;
    }
    function updateRow(row,entry) {
      row.entry = entry;
      const postedAt = entry.presentation?.postedAt,time = postedAt ? Date.parse(postedAt) : entry.lastViewedAt;
      setText(row.time,postedAt ? formatTime(time) : t('history.viewedAt',{time:formatTime(time)}));row.time.dateTime = new Date(time).toISOString();
      row.time.title = t('history.lastViewed')+' · '+formatTime(entry.lastViewedAt);
      for (const update of row.textUpdates) update();
      setText(row.open,t('history.open'));setText(row.remove,t('history.delete'));row.remove.disabled = busy;
      row.remove.setAttribute('aria-label',t('history.delete') + ' · ' + (entry.author || entry.id));
      if (row.noAnalysis) setText(row.noAnalysis,t(['incomplete','failed'].includes(entry.analysis?.verificationStatus)?'status.incomplete':'history.noAnalysis'));
      if (row.summary) setText(row.summary,t(row.details.open ? 'history.hideAnswer' : 'history.showAnswer'));
      const labels = row.answerLabels,analysis = entry.analysis;
      if (labels?.tokens) setText(labels.tokens,t('history.tokens',{count:number(totalTokens(analysis.usage)) + (analysis.usageComplete ? '' : '+')}));
      if (labels?.model) setText(labels.model,t('history.model',{model:analysis.model}));
      if (labels?.warning) setText(labels.warning,t('history.previousAnswer'));
      if (labels?.commentsHeading) setText(labels.commentsHeading,t('history.comments'));
      for (const button of labels?.copyButtons || []) button.title = t('history.copy');
    }
    function listHasSelection() {
      const selection = environment.getSelection?.();
      return Boolean(selection && !selection.isCollapsed && ( $('history-list').contains?.(selection.anchorNode) || $('history-list').contains?.(selection.focusNode)));
    }
    function renderList(shown,force) {
      // Incoming completed answers may replace content. Let readers finish
      // selecting/copying their current text before applying passive updates.
      if (!force && listHasSelection()) {listRenderPending = true;return;}
      listRenderPending = false;
      const liveIds = new Set(filterEntries(entries,'',now(),ttl).map(entry => entry.id));
      for (const [id] of rows) if (!liveIds.has(id)) {rows.delete(id);expanded.delete(id);expandedText.delete(id);expandedText.delete(id+':quote');}
      if (imageViewer && !liveIds.has(imageViewer.entryId)) closeImageViewer();
      const nodes = shown.slice(0,visibleLimit).map(entry => {
        let row = rows.get(entry.id);
        if (!row || row.signature !== displaySignature(entry)) {row = buildRow(entry);rows.set(entry.id,row);}
        updateRow(row,entry);return row.node;
      });
      const list = $('history-list'),wanted = new Set(nodes);
      for (let index = 0;index < nodes.length;index++) if (list.childNodes[index] !== nodes[index]) list.insertBefore(nodes[index],list.childNodes[index] || null);
      for (const child of [...list.childNodes]) if (!wanted.has(child)) list.removeChild(child);
    }
    function renderStatus() {
      $('history-status').textContent = status ? t(status.key) : loading && !loaded ? t('history.loading') : '';
      $('history-status').dataset.state = status?.error ? 'error' : 'success';
    }
    function render({forceList = false} = {}) {
      ui.apply(document,language);document.title = 'SuperX · ' + t('history.title');renderStatus();
      if (imageViewer) updateImageViewer();
      $('history-enabled').checked = enabled;$('history-enabled').disabled = busy || !loaded;
      $('refresh-history').disabled = busy || loading;
      const available = filterEntries(entries,'',now(),ttl),query = $('history-search').value,shown = query.trim() ? filterEntries(entries,query,now(),ttl) : available;
      $('clear-history').disabled = busy || !loaded || !available.length;
      $('confirm-clear').disabled = busy;$('cancel-clear').disabled = busy;
      $('history-list').setAttribute('aria-busy',String(loading || busy));
      $('history-count').textContent = loaded ? t('history.count',{count:number(shown.length)}) : '';
      $('history-empty').hidden = !loaded || Boolean(shown.length);
      $('empty-title').textContent = t(available.length ? 'history.noMatches' : 'history.empty');
      $('empty-help').textContent = available.length ? '' : t('history.emptyHelp');
      $('history-more').hidden = shown.length <= visibleLimit;$('more-history').disabled = busy || loading;
      renderList(shown,forceList);
      scheduleExpiry();
    }
    function scheduleExpiry() {
      if (expiryTimer !== null) environment.clearTimeout?.(expiryTimer);
      if (!environment.setTimeout || !loaded) return;
      const soonest = entries.filter(entry => entry.lastViewedAt > now()-ttl).reduce((value,entry) => Math.min(value,entry.lastViewedAt+ttl),Infinity);
      if (Number.isFinite(soonest)) expiryTimer = environment.setTimeout(() => {expiryTimer = null;if (soonest <= now()) render({forceList:true});else scheduleExpiry();},Math.max(1,Math.min(soonest-now()+1,60000)));
    }
    function accept(result) {
      if (!result?.ok || !Array.isArray(result.entries) || typeof result.enabled !== 'boolean') throw new Error('History response unavailable');
      entries = normalizeEntries(result.entries);enabled = result.enabled;
      ttl = Number.isFinite(result.limits?.ttlMs) && result.limits.ttlMs > 0 ? Math.min(result.limits.ttlMs,TTL) : TTL;
      loaded = true;
    }
    async function refresh({preserveStatus = false,forceList = true} = {}) {
      if (busy) { refreshQueued = true;return; }
      const revision = ++requestRevision;loading = true;if (!preserveStatus) setStatus(null);render();
      try { const result = await chrome.runtime.sendMessage({type:'GET_HISTORY'});if (revision !== requestRevision) return;accept(result); }
      catch { if (revision === requestRevision) setStatus('history.error',true); }
      finally { if (revision === requestRevision) { loading = false;render({forceList}); } }
    }
    async function mutate(message,success,error) {
      if (busy || !loaded) return;
      ++requestRevision;loading = false;busy = true;setStatus(null);render();
      try {
        const result = await chrome.runtime.sendMessage(message);accept(result);setStatus(success);
        if (message.type === 'CLEAR_HISTORY') { $('clear-confirmation').hidden = true;expanded.clear();expandedText.clear();$('history-search').focus(); }
        if (message.type === 'DELETE_HISTORY') { expanded.delete(message.id);$('history-search').focus(); }
      } catch { setStatus(error,true); }
      finally {
        busy = false;render({forceList:true});
        if (refreshQueued) { refreshQueued = false;await refresh({preserveStatus:true,forceList:false}); }
      }
    }
    function historyChanged() {
      if (busy) { refreshQueued = true;return; }
      if (notificationTimer !== null) environment.clearTimeout?.(notificationTimer);
      if (!environment.setTimeout) { refresh({preserveStatus:true,forceList:false});return; }
      notificationTimer = environment.setTimeout(() => { notificationTimer = null;refresh({preserveStatus:true,forceList:false}); },250);
    }
    async function start() {
      const dialog = $('history-image-dialog');
      if (dialog) {
        $('history-image-close').addEventListener('click',closeImageViewer);
        $('history-image-previous').addEventListener('click',() => {if (imageViewer?.index > 0) {imageViewer.index--;updateImageViewer();}});
        $('history-image-next').addEventListener('click',() => {if (imageViewer && imageViewer.index < imageViewer.items.length-1) {imageViewer.index++;updateImageViewer();}});
        $('history-image-preview').addEventListener('error',() => {$('history-image-preview').hidden = true;$('history-image-failed').hidden = false;});
        dialog.addEventListener('close',() => {imageViewer = null;$('history-image-preview').removeAttribute('src');});
        dialog.addEventListener('click',event => {if (event.target === dialog) closeImageViewer();});
        dialog.addEventListener('keydown',event => {
          if (!imageViewer) return;
          if (event.key === 'ArrowLeft' && imageViewer.index > 0) {event.preventDefault();imageViewer.index--;updateImageViewer();}
          if (event.key === 'ArrowRight' && imageViewer.index < imageViewer.items.length-1) {event.preventDefault();imageViewer.index++;updateImageViewer();}
        });
      }
      $('history-search').addEventListener('input',() => {visibleLimit = PAGE_SIZE;render({forceList:true});});
      $('more-history').addEventListener('click',() => {visibleLimit += PAGE_SIZE;render({forceList:true});});
      $('refresh-history').addEventListener('click',refresh);
      $('history-enabled').addEventListener('change',() => mutate({type:'SET_HISTORY_ENABLED',enabled:$('history-enabled').checked},'history.saved','history.recordingError'));
      $('clear-history').addEventListener('click',() => { if (busy || !loaded || !entries.length) return;$('clear-confirmation').hidden = false;$('confirm-clear').focus(); });
      $('cancel-clear').addEventListener('click',() => { if (busy) return;$('clear-confirmation').hidden = true;$('clear-history').focus(); });
      $('confirm-clear').addEventListener('click',() => mutate({type:'CLEAR_HISTORY'},'history.cleared','history.clearError'));
      document.addEventListener?.('keydown',event => { if (event.key === 'Escape' && !$('clear-confirmation').hidden && !busy) { $('clear-confirmation').hidden = true;$('clear-history').focus(); } });
      document.addEventListener?.('selectionchange',() => {if (listRenderPending && !listHasSelection()) render();});
      chrome.runtime.onMessage?.addListener(message => {
        if (message?.type === 'UI_LANGUAGE_CHANGED') { localeRevision++;automaticLanguage = ui.normalizeLanguage(message.language);language = ui.resolveLanguage(settings.interfaceLanguage,automaticLanguage);render(); }
        if (message?.type === 'HISTORY_CHANGED') historyChanged();
      });
      chrome.storage?.onChanged?.addListener((changes,area) => {
        if (area !== 'local') return;
        if (changes.settings) { settingsRevision++;settings = core.normalizeSettings(changes.settings.newValue); }
        if (changes.uiLanguage) { localeRevision++;automaticLanguage = ui.normalizeLanguage(changes.uiLanguage.newValue); }
        if (changes.settings || changes.uiLanguage) { language = ui.resolveLanguage(settings.interfaceLanguage,automaticLanguage);render(); }
        // The store key is intentionally not interpreted here; the worker
        // owns pruning and redaction of persisted history data.
        if (changes.superxHistory || changes.superxHistoryEnabled) historyChanged();
      });
      environment.addEventListener?.('unload',() => { if (expiryTimer !== null) environment.clearTimeout?.(expiryTimer);if (notificationTimer !== null) environment.clearTimeout?.(notificationTimer); });
      render();const revision = localeRevision,configRevision = settingsRevision;
      await Promise.all([
        refresh(),
        (async () => {
          try {
            const [local,locale,config] = await Promise.all([
              chrome.storage?.local?.get?.(['uiLanguage']) || {},
              chrome.runtime.sendMessage({type:'GET_UI_LANGUAGE'}).catch(() => null),
              chrome.runtime.sendMessage({type:'GET_CONFIG'}).catch(() => null),
            ]);
            if (config?.ok && settingsRevision === configRevision) settings = core.normalizeSettings(config.settings);
            if (localeRevision === revision) automaticLanguage = ui.normalizeLanguage(locale?.language || local.uiLanguage || automaticLanguage);
            language = ui.resolveLanguage(settings.interfaceLanguage,automaticLanguage);render();
          } catch { /* History remains usable when the locale lookup fails. */ }
        })(),
      ]);
    }
    return Object.freeze({start,refresh,render});
  }
  return Object.freeze({create,safePostUrl,safeSourceUrl,filterEntries,normalizeEntries});
});
