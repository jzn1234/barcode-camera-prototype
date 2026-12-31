'use strict';

(() => {
  const caller = window.opener;
  const params = new URLSearchParams(location.hash.slice(1));
  const origin = params.get('origin'), nonce = params.get('nonce');
  history.replaceState(null, '', location.pathname);
  if (window !== window.top || !caller || caller === window || caller.closed ||
      typeof caller.postMessage !== 'function' ||
      params.getAll('nonce').length !== 1 || params.getAll('origin').length !== 1 ||
      !/^[a-f0-9]{32}$/.test(nonce) ||
      !/^https:\/\/(?:[a-z0-9][a-z0-9-]*-)?script\.googleusercontent\.com$/.test(origin)) return;

  const el = id => document.getElementById(id);
  const status = message => { el('status').textContent = message; };
  const codes = [], owners = [];
  let draftOptIn = false, draftSeq = 0, draftSavedSeq = 0, draftSavedCount = 0;
  let draftSnapshot = null, draftRetryTimer, draftRetryAttempts = 0;
  let ownerLabels = null, ownerSlot = 0, ownerEpoch = 0, editingQty = false;
  const photos = new Map(), photoMissing = new Set();
  const MAX_PHOTOS = 25, MAX_JPEG = 48000;
  let startAuthorized = false, photoOptIn = false, photoEnabled = false, everScanned = false, frozenBatch = null, photoEpoch = 0;

  // A small camera crop, not a screenshot. Re-encoding via canvas creates a
  // new JPEG without camera metadata. It exists only in this tab's memory.
  function capturePhoto(frame) {
    // Only a frozen pixel canvas from the exact decoded image is accepted.
    // Never sample the currently playing video after an async decoder result.
    if (!frame || !Number.isFinite(frame.width) || !Number.isFinite(frame.height) ||
        frame.width < 100 || frame.height < 100) return null;
    const width = frame.width, height = frame.height;
    const canvas = document.createElement('canvas');
    try {
      const context = canvas.getContext('2d');
      if (!context) return null;
      let priorSize;
      for (const max of [960,720,560,400,280]) {
        const scale = Math.min(1,max/Math.max(width,height));
        const targetWidth = Math.max(1,Math.floor(width*scale)), targetHeight = Math.max(1,Math.floor(height*scale));
        const size = targetWidth + 'x' + targetHeight;
        if (priorSize === size) continue;
        priorSize = size;
        canvas.width = targetWidth;
        canvas.height = targetHeight;
        context.drawImage(frame,0,0,width,height,0,0,canvas.width,canvas.height);
        for (const quality of max >= 720 ? [.55,.35] : [.65,.45,.3]) {
          const data = canvas.toDataURL('image/jpeg',quality);
          const prefix = 'data:image/jpeg;base64,';
          if (data.startsWith(prefix)) {
            const jpeg = data.slice(prefix.length);
            if (jpeg.length <= MAX_JPEG && jpeg.length > 4 && jpeg.startsWith('/9j/') &&
                /^[A-Za-z0-9+/]+={0,2}$/.test(jpeg) && jpeg.length % 4 === 0) return jpeg;
          }
        }
      }
    } catch (_) { /* Keep JAN usable even when the photograph can't be captured. */ }
    finally { canvas.width=canvas.height=0; }
    return null;
  }
  let held = '', duplicateCandidate = null, sending = false, acknowledged = false, sentCount = 0, audio;
  let session, activation = 'waiting', pageHidden = false, disconnected = false, selectedDevice = '', allowHD = true;

  function validJan(code) {
    if (typeof code !== 'string' || !/^(?:\d{8}|\d{13})$/.test(code)) return false;
    return [...code].reverse().reduce((sum, n, i) => sum + n * (i % 2 ? 3 : 1), 0) % 10 === 0;
  }

  // GS1 Japan: the lower publication barcode (192 + classification + price)
  // identifies no individual title. Only the upper ISBN is an inventory item.
  const bookPrice = code => typeof code === 'string' && /^192\d{10}$/.test(code);

  function forgetPhotoIfUnused(code) {
    if (!codes.includes(code)) {
      photos.delete(code); photoMissing.delete(code);
      if (duplicateCandidate === code) duplicateCandidate = null;
    }
  }

  function groupQuantity(code, slot) {
    return codes.reduce((n, value, index) => n + Number(value === code && owners[index] === slot), 0);
  }

  function changeGroup(code, slot, quantity) {
    if (sending || !ownerLabels) return;
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > 100) { status('数量は0〜100個で指定してください。'); render(); return; }
    const previous = groupQuantity(code,slot);
    if (!previous || codes.length - previous + quantity > 100) {
      status('合計100個以内で数量を指定してください。'); render(); return;
    }
    if (quantity > previous) {
      for (let i=previous; i<quantity; i++) { codes.push(code); owners.push(slot); }
    } else {
      let remove = previous-quantity;
      for (let i=codes.length-1; i>=0 && remove>0; i--) {
        if (codes[i] !== code || owners[i] !== slot) continue;
        codes.splice(i,1); owners.splice(i,1); remove--;
      }
      forgetPhotoIfUnused(code);
    }
    status(quantity ? '数量を変更しました（未登録）。' : '読み取り一覧から削除しました（未登録）。');
    checkpointDraft();
    render();
  }

  function renderOwnerRows() {
    editingQty = false;
    const groups = new Map();
    for (let i=codes.length-1; i>=0; i--) {
      const key = codes[i]+'/'+owners[i];
      if (!groups.has(key)) groups.set(key,{code:codes[i],slot:owners[i],qty:0});
      groups.get(key).qty++;
    }
    const rows = [];
    for (const {code,slot,qty} of groups.values()) {
      const row = document.createElement('li');
      const desc = document.createElement('span');
      desc.textContent = code + '　'+ownerLabels[slot];
      const controls = document.createElement('div');
      controls.className = 'qtyControls';
      const minus = document.createElement('button');
      minus.type = 'button'; minus.textContent = '−';
      minus.setAttribute('aria-label','数量を1個減らす '+code+' '+ownerLabels[slot]);
      minus.disabled = sending;
      minus.onclick = event => { if (event.isTrusted === true) changeGroup(code,slot,qty-1); };
      const input = document.createElement('input');
      input.type = 'number'; input.inputMode='numeric'; input.min='0'; input.max='100'; input.step='1';
      input.value = String(qty); input.disabled = sending;
      input.setAttribute('aria-label','数量 '+code+' '+ownerLabels[slot]);
      input.onfocus = event => { if (event.isTrusted === true) editingQty = true; };
      input.onblur = () => { editingQty = false; };
      input.onchange = event => {
        editingQty = false;
        if (event.isTrusted !== true || !/^\d{1,3}$/.test(input.value)) { input.value=String(qty); return; }
        changeGroup(code,slot,Number(input.value));
      };
      const plus = document.createElement('button');
      plus.type='button'; plus.textContent='+';
      plus.setAttribute('aria-label','数量を1個増やす '+code+' '+ownerLabels[slot]);
      plus.disabled = sending || codes.length >= 100;
      plus.onclick = event => { if (event.isTrusted === true) changeGroup(code,slot,qty+1); };
      controls.append(minus,input,plus); row.append(desc,controls); rows.push(row);
    }
    el('list').replaceChildren(...rows);
  }

  function chooseOwner(slot, event) {
    if (!ownerLabels || sending || event?.isTrusted !== true || slot === ownerSlot) return;
    ownerSlot = slot;
    ownerEpoch++;
    duplicateCandidate = null;
    // The legacy library does not expose capture-time metadata. Stop its old
    // reader before any callbacks under a new owner can be accepted.
    const current = session;
    if (current && !current.hd) {
      activation = 'auto';
      stopCamera(current);
    }
    status('次に読み取る商品の持ち主：'+ownerLabels[slot]+'（読み取り済み商品は変更されません）');
    render();
  }
  el('owner0').onclick = event => chooseOwner(0,event);
  el('owner1').onclick = event => chooseOwner(1,event);

  // The existing role=status announces accepted reads to assistive technology.
  // This short visual cue duplicates that message without double announcements.
  let toastTimer;
  function clearScanToast() {
    clearTimeout(toastTimer);
    el('scanToast').classList.remove('visible');
  }
  function showScanToast(message = '✓ スキャンしました') {
    clearTimeout(toastTimer);
    el('scanToast').textContent = message;
    el('scanToast').classList.add('visible');
    toastTimer = setTimeout(clearScanToast, 700);
  }

  function renderDraftStatus() {
    const note = el('draftStatus');
    note.hidden = !draftOptIn || acknowledged;
    if (!draftOptIn) return;
    note.textContent = draftSeq===0 ? '読み取るたびに元の登録画面で下書きを保存します。'
      : draftSeq === draftSavedSeq ? '下書き保存済み：'+draftSavedCount+'個（未登録）'
      : '下書き保存を確認中：'+draftSavedCount+'/'+codes.length+'個。確認できない場合はこのタブを閉じないでください。';
  }

  function transmitDraft() {
    clearTimeout(draftRetryTimer);
    if (!draftOptIn || !draftSnapshot || !hasCaller() || sending || draftSavedSeq===draftSeq) return;
    try { caller.postMessage(draftSnapshot, origin); } catch (_) {}
    // Bounded re-send of the same snapshot/sequence after lost ACK, without
    // blocking scanning or invoking any external connection.
    if (++draftRetryAttempts < 4) draftRetryTimer=setTimeout(transmitDraft,1500);
  }
  function checkpointDraft() {
    if (!draftOptIn || !hasCaller() || sending) return;
    draftSnapshot = {type:'jan-draft',nonce,seq:++draftSeq,codes:codes.slice()};
    if (ownerLabels) draftSnapshot.owners = owners.slice();
    draftRetryAttempts=0;
    renderDraftStatus();
    transmitDraft();
  }

  function render() {
    if (duplicateCandidate && !codes.includes(duplicateCandidate)) duplicateCandidate = null;
    if (ownerLabels) {
      el('owner0').textContent=ownerLabels[0]; el('owner1').textContent=ownerLabels[1];
      el('owner0').setAttribute('aria-pressed',String(ownerSlot===0));
      el('owner1').setAttribute('aria-pressed',String(ownerSlot===1));
      el('owner0').disabled=el('owner1').disabled=sending;
      el('more').textContent='同じ商品をもう1個（'+ownerLabels[ownerSlot]+'）';
      renderOwnerRows();
    }
    renderDraftStatus();
    el('count').textContent = (acknowledged ? sentCount : codes.length) + ' 個';
    el('edit').hidden = sending || !codes.length;
    el('more').disabled = codes.length >= 100;
    el('duplicateHint').hidden = sending || !duplicateCandidate || !codes.length;
    if (duplicateCandidate && codes.length) {
      el('duplicateHint').textContent = '同じ商品を再検知しました。もう1個ある場合は「同じ商品 +1」を押してください。';
      el('more').textContent = '同じ商品 +1' + (ownerLabels ? '（'+ownerLabels[ownerSlot]+'）' : '');
    } else if (!ownerLabels) el('more').textContent = '同じ商品をもう1個';

    el('finishBar').hidden = !codes.length && !acknowledged;
    el('send').hidden = !codes.length || acknowledged;
    el('continue').hidden = sending || !codes.length || codes.length >= 100;
    el('closeTab').hidden = !acknowledged;
    el('batchStatus').textContent = acknowledged ? sentCount + '個を送信済み・登録画面で確定してください（未登録）'
      : '読み取り ' + codes.length + '個・まだ未登録' +
        (photoEnabled && photoMissing.size ? '（写真なし '+photoMissing.size+'種類）' : '');
    el('send').textContent = sending ? '読み取り内容を再送（' + codes.length + '個）'
      : '終了して登録画面へ（' + codes.length + '個）';
  }

  function add(code, evidence, fromScan = false, explicitRepeat = false) {
    if (sending || codes.length >= 100 || !validJan(code) || bookPrice(code)) return false;
    const repeated = codes.includes(code);
    const needsPhoto = photoEnabled && fromScan && !photos.has(code) && !photoMissing.has(code);
    if (needsPhoto && photos.size + photoMissing.size >= MAX_PHOTOS) {
      status('写真付きで一度に読み取れるのは25種類までです。未読の商品はまだ数えていません。「終了して登録画面へ」を押してください。');
      return false;
    }
    let captured = true;
    if (needsPhoto) {
      const jpeg = evidence?.epoch === photoEpoch ? capturePhoto(evidence.canvas) : null;
      if (jpeg) photos.set(code,jpeg);
      else { captured = false; photoMissing.add(code); }
    }
    everScanned = true;
    if (!ownerLabels) {
      const row = document.createElement('li');
      row.textContent = code;
      el('list').prepend(row);
    }
    codes.push(code);
    if (ownerLabels) owners.push(ownerSlot);
    checkpointDraft();
    render();
    const message = codes.length === 100 ? '100個読み取り済み（未登録）。終了して登録画面へ進んでください。'
      : code + (ownerLabels ? '（'+ownerLabels[ownerSlot]+'）' : '') + ' を読み取りました。続けてかざすか、終了して登録画面へ進んでください。';
    status(message + (captured ? '' : ' 周囲の写真は取得できませんでした。JANは読み取り済みです。'));
    if (fromScan || explicitRepeat) showScanToast(repeated || explicitRepeat ? '✓ 同じ商品 +1' : '✓ スキャンしました');
    if (audio?.state === 'running') {
      const tone = audio.createOscillator(), gain = audio.createGain();
      tone.frequency.value = 880;
      gain.gain.value = 0.08;
      tone.connect(gain).connect(audio.destination);
      tone.start();
      tone.stop(audio.currentTime + 0.1);
    }
    return true;
  }

  el('photoOff').onchange = event => {
    if (!photoOptIn || sending || event?.isTrusted !== true) {
      el('photoOff').checked = !photoEnabled;
      return;
    }
    photoEpoch++;
    photoEnabled = !el('photoOff').checked;
    if (!photoEnabled) {
      photos.clear();
      photoMissing.clear();
      status('画像を破棄しました。JANだけを登録画面に渡します。');
    } else {
      status('画像の取得を再開しました。以前の読み取り分は写真なしのまま、これから読み取る商品を撮影します。');
    }
    render();
  };

  el('continue').onclick = () => {
    if (sending || !codes.length || codes.length >= 100) return;
    status('次のバーコードをかざしてください。読み取り済みの商品はまだ登録されていません。');
    el('reader').scrollIntoView?.({block:'nearest'});
  };
  el('more').onclick = () => {
    // Never silently change a stale "same product" action into another JAN.
    if (duplicateCandidate && !codes.includes(duplicateCandidate)) {
      duplicateCandidate = null;
      status('この商品は一覧から削除済みです。対象の商品を読み取ってください。');
      render();
      return;
    }
    const code = duplicateCandidate || codes[codes.length - 1];
    if (add(code,null,false,true)) status('同じ商品を1個追加しました（未登録）。');
  };
  el('undo').onclick = () => {
    if (sending || !codes.length) return;
    const code = codes.pop();
    if (!codes.includes(code) && duplicateCandidate === code) duplicateCandidate = null;
    if (ownerLabels) owners.pop();
    forgetPhotoIfUnused(code);
    status(code + ' を取り消しました。');
    if (!ownerLabels) el('list').firstChild.remove();
    checkpointDraft();
    render();
  };

  document.addEventListener('click', event => {
    if (!event.isTrusted || sending || audio?.state === 'running') return;
    try {
      audio ??= new (window.AudioContext || window.webkitAudioContext)();
      audio.resume().catch(() => {});
    } catch (_) { /* 読み取り結果は画面でも表示 */ }
  });

  function hasCaller() {
    if (window.opener !== caller || caller.closed) disconnected = true;
    return !disconnected;
  }

  function canScan() {
    return !sending && !pageHidden && !document.hidden && hasCaller();
  }

  function syncCamera() {
    if (!canScan()) {
      if (!sending && !hasCaller()) {
        el('start').hidden = true;
        status('元の画面から開き直してください。');
      }
      if (session) stopCamera(session);
      return;
    }
    if (session) return;
    if (activation === 'auto') return startCamera();
    el('start').hidden = false;
    status(activation === 'retry'
      ? 'カメラを起動できませんでした。カメラの使用を許可して再試行するか、元の画面で写真か手入力をお試しください。'
      : 'ボタンをタップすると読み取りを開始します。');
  }

  function stopTracks(video) {
    for (const track of video?.srcObject?.getTracks?.() || []) {
      try { track.stop(); } catch (_) { /* already stopped */ }
    }
  }

  async function stopCamera(current) {
    current.cancelled = true;
    current.live = false;
    hideCameraSettings();
    clearTimeout(current.check);
    clearTimeout(current.timeout);
    if (!current.started) {
      // Permission/start may still be pending. Release any already attached stream
      // and keep the slot reserved until the library settles.
      stopTracks(current.video);
      return;
    }
    if (current.stopping) return;
    current.stopping = true;
    try {
      await current.reader.stop();
    } catch (_) {
      // The library can fail during cleanup if the preview never played.
      stopTracks(current.video);
    }
    session = null;
    syncCamera();
  }

  // html5-qrcode 2.3.8 appends its video and discards play()'s promise.
  // Observe that single call on the local preview, without changing browser prototypes.
  function observePlayback(container, current) {
    const append = container.append;
    const ownAppend = Object.getOwnPropertyDescriptor(container, 'append');
    container.append = function (...nodes) {
      append.apply(this, nodes);
      const video = this.querySelector('video');
      if (!video || current.video) return;
      current.video = video;
      const play = video.play;
      const ownPlay = Object.getOwnPropertyDescriptor(video, 'play');
      if (typeof play !== 'function') return;
      video.play = function () {
        if (ownPlay) Object.defineProperty(video, 'play', ownPlay);
        else delete video.play;
        const result = play.call(video);
        current.playback = result?.then(() => true, () => false);
        if (current.cancelled) stopTracks(video);
        return result;
      };
    };
    return () => {
      if (ownAppend) Object.defineProperty(container, 'append', ownAppend);
      else delete container.append;
    };
  }

  function previewFailed(current) {
    if (current.cancelled) return;
    if (canScan()) activation = 'retry';
    stopCamera(current);
  }

  function checkPreview(current) {
    if (current.cancelled) return;
    if (!canScan()) {
      if (!sending && !hasCaller()) {
        el('start').hidden = true;
        status('元の画面から開き直してください。');
      }
      return stopCamera(current);
    }
    const video = current.video;
    if ((current.live && video?.paused) || video?.ended || video?.error) return previewFailed(current);
    // Closing the opener need not fire any lifecycle event in this window.
    current.check = setTimeout(() => checkPreview(current), 500);
  }

  function hideCameraSettings() {
    el('cameraSettings').hidden = true;
    el('lensLabel').hidden = el('zoomLabel').hidden = el('focus').hidden = true;
    el('cameraHint').textContent = '';
  }

  // Device data remains in the scanner tab. It is never sent or stored.
  async function showCameraSettings(current) {
    const track = current.video?.srcObject?.getVideoTracks?.()[0];
    let settings = {}, capabilities = {};
    try { settings = track?.getSettings?.() || {}; capabilities = track?.getCapabilities?.() || {}; } catch (_) {}
    let devices = [];
    try { devices = await navigator.mediaDevices.enumerateDevices(); } catch (_) {}
    if (session !== current || !current.live || !canScan()) return;
    const lenses = devices.filter(device => device.kind === 'videoinput' && device.deviceId);
    const selector = el('lens');
    if (lenses.length > 1) {
      const automatic = document.createElement('option');
      automatic.value = '';
      automatic.textContent = '背面カメラ（自動選択）';
      selector.replaceChildren(automatic);
      lenses.forEach((device, index) => {
        const option = document.createElement('option');
        option.value = device.deviceId;
        option.textContent = device.label || 'カメラ '+(index+1);
        selector.append(option);
      });
      selector.value = lenses.some(device => device.deviceId === settings.deviceId)
        ? settings.deviceId : selectedDevice;
      current.lenses = new Set(['', ...lenses.map(device => device.deviceId)]);
      el('lensLabel').hidden = false;
    }
    const range = capabilities.zoom;
    if (typeof track?.applyConstraints === 'function' && Number.isFinite(range?.min) &&
        Number.isFinite(range?.max) && range.max > range.min) {
      const zoom = el('zoom');
      zoom.min = range.min; zoom.max = range.max;
      zoom.step = Number.isFinite(range.step) && range.step > 0 ? range.step : 0.1;
      zoom.value = Number.isFinite(settings.zoom) ? settings.zoom : range.min;
      current.zoom = range;
      el('zoomLabel').hidden = false;
    }
    if (typeof track?.applyConstraints === 'function' && Array.isArray(capabilities.focusMode) &&
        capabilities.focusMode.includes('continuous')) {
      current.focus = true;
      el('focus').hidden = false;
    }
    current.track = track;
    el('cameraSettings').hidden = el('lensLabel').hidden && el('zoomLabel').hidden && el('focus').hidden;
  }

  el('lens').onchange = event => {
    const current = session, value = el('lens').value;
    if (event.isTrusted !== true || !current?.live || !canScan() || !current.lenses?.has(value)) return;
    selectedDevice = value;
    activation = 'auto'; // a trusted manual camera change authorizes this restart
    status('カメラを切り替え中…');
    stopCamera(current);
  };

  async function adjustCamera(current, constraints) {
    if (current.adjusting) return;
    current.adjusting = true;
    try {
      await current.track.applyConstraints({ advanced:[constraints] });
      if (session === current && current.live) el('cameraHint').textContent = 'カメラ設定を変更しました';
    } catch (_) {
      if (session === current && current.live) el('cameraHint').textContent = 'このカメラでは設定を変更できません';
    } finally { current.adjusting = false; }
  }

  el('zoom').onchange = event => {
    const current = session, value = Number(el('zoom').value);
    if (event.isTrusted !== true || !current?.live || !canScan() || !current.zoom ||
        !Number.isFinite(value) || value < current.zoom.min || value > current.zoom.max) return;
    adjustCamera(current, { zoom:value });
  };
  el('focus').onclick = event => {
    const current = session;
    if (event.isTrusted !== true || !current?.live || !canScan() || !current.focus) return;
    adjustCamera(current, { focusMode:'continuous' });
  };

  // JAN codes are wide; keep the entire number and its quiet zones in a
  // broad central band rather than decoding the whole scene on every frame.
  function scanBox(width, height) {
    return {
      width: Math.max(50, Math.floor(width * 0.92)),
      height: Math.max(50, Math.floor(height * 0.62))
    };
  }

  async function startCamera() {
    // Keep the slot until start and any subsequent stop have both settled.
    const current = { live:false, cancelled:false, ownerEpoch };
    session = current;
    el('start').hidden = true;
    status('カメラを起動中…');
    const container = el('reader');
    const restore = observePlayback(container, current);
    checkPreview(current);
    try {
      const formats = Html5QrcodeSupportedFormats;
      const hd = allowHD && typeof window.LoftHDReader === 'function';
      current.hd = hd;
      current.reader = hd ? new window.LoftHDReader('reader', () => {
        if (session !== current || current.cancelled) return;
        allowHD = false;
        if (canScan()) activation = 'auto';
        stopCamera(current);
      }, () => photoEnabled && !sending ? photoEpoch : null, () => ownerEpoch) : new Html5Qrcode('reader', {
        formatsToSupport:[formats.EAN_8, formats.EAN_13], useBarCodeDetectorIfSupported:false
      });
      const camera = selectedDevice || { facingMode:'environment' };
      const videoConstraints = {
        ...(selectedDevice ? {deviceId:{exact:selectedDevice}} : {facingMode:{ideal:'environment'}}),
        width:{ideal:1280}, height:{ideal:720}
      };
      await current.reader.start(camera, { fps:10, disableFlip:true, qrbox:scanBox, videoConstraints }, (code, evidence, capturedOwnerEpoch) => {
        if (!current.live || session !== current || !canScan() || current.video?.paused || editingQty ||
            (ownerLabels && (current.hd ? capturedOwnerEpoch : current.ownerEpoch) !== ownerEpoch) ||
            !validJan(code) || codes.length >= 100) return;
        if (bookPrice(code)) {
          // Do not alter held, or alternating lower/upper codes would count a book twice.
          if (current.priceWarning !== code) {
            current.priceWarning = code;
            status('書籍の下段（価格コード）は数えません。上段のISBN（978・979から始まるバーコード）をかざしてください。');
          }
          return;
        }
        if (held === code) {
          // A decode miss isn't proof that the item left the camera. Avoid
          // silently adding another unit when focus briefly drops.
          if (codes.includes(code) && duplicateCandidate !== code) {
            duplicateCandidate = code;
            el('duplicateHint').hidden = false;
            el('duplicateHint').textContent = '同じ商品を再検知しました。もう1個ある場合は「同じ商品 +1」を押してください。';
            el('more').textContent = '同じ商品 +1' + (ownerLabels ? '（'+ownerLabels[ownerSlot]+'）' : '');
          }
          return;
        }
        current.priceWarning = '';
        duplicateCandidate = null;
        if (add(code,current.hd ? evidence : null,true)) held = code;
        else render();
      });
    } catch (_) {
      clearTimeout(current.check);
      clearTimeout(current.timeout);
      stopTracks(current.video || container.querySelector('video'));
      session = null;
      selectedDevice = '';
      if (current.hd) allowHD = false;
      activation = 'retry';
      syncCamera();
      return;
    } finally {
      restore();
    }
    current.started = true;
    current.video ??= container.querySelector('video');
    if (current.cancelled || !canScan()) return stopCamera(current);
    const video = current.video;
    for (const type of ['pause', 'error', 'ended']) {
      video?.addEventListener?.(type, () => previewFailed(current));
    }
    if (current.cancelled) return;
    if (current.playback) {
      current.timeout = setTimeout(() => previewFailed(current), 8000);
      const played = await current.playback;
      clearTimeout(current.timeout);
      if (current.cancelled) return;
      if (!canScan()) return stopCamera(current);
      if (!played) return previewFailed(current);
    }
    if (video?.paused || video?.ended || video?.error) return previewFailed(current);
    current.live = true;
    status('枠の中央にバーコード全体を横向きに入れてください。ピントが合わない場合は少し離すかカメラを切り替えてください。');
    showCameraSettings(current);
  }

  el('start').onclick = event => {
    if (event?.isTrusted !== true || session || activation === 'auto' || !canScan()) return;
    activation = 'manual';
    return startCamera();
  };
  document.addEventListener('visibilitychange', () => { if (document.hidden) clearScanToast(); syncCamera(); });
  window.addEventListener('pagehide', () => { pageHidden = true; clearScanToast(); syncCamera(); });
  window.addEventListener('pageshow', () => { pageHidden = false; syncCamera(); });

  el('send').onclick = () => {
    if (!codes.length) return;
    if (!sending) {
      sending = true;
      clearTimeout(draftRetryTimer);
      clearScanToast();
      const batch = { type:'jan-batch', nonce, codes:Object.freeze(codes.slice()) };
      if (ownerLabels) batch.owners = Object.freeze(owners.slice());
      if (photoEnabled && photos.size) batch.photos = Object.freeze(Array.from(photos, ([jan,jpeg]) => Object.freeze({jan,jpeg})));
      frozenBatch = Object.freeze(batch);
      el('photoOff').disabled = true;
      el('start').hidden = true;
      syncCamera();
      render();
    }
    status('読み取り終了。登録画面へ戻っています。自動で戻らない場合は元のタブを開いてください。まだ登録されていません。');
    if (!hasCaller()) return status('元の画面に送信できません。下の一覧を確認してください。このタブを閉じないでください。');
    try { caller.postMessage(frozenBatch, origin); }
    catch (_) { return status('送信できませんでした。読み取り内容を再送してください。このタブを閉じないでください。'); }
    try { caller.focus(); } catch (_) { /* iOS may deny tab focus */ }
  };

  window.addEventListener('message', event => {
    const data = event.data;
    if (event.isTrusted !== true || event.source !== caller || event.origin !== origin ||
        !hasCaller() || data?.nonce !== nonce || !Object.hasOwn(data, 'nonce') ||
        !Object.hasOwn(data, 'type')) return;
    if (data.type === 'jan-draft-saved') {
      if (!draftOptIn || Reflect.ownKeys(data).length !== 4 ||
          !Object.hasOwn(data,'seq') || !Object.hasOwn(data,'count') ||
          !Number.isInteger(data.seq) || data.seq <= draftSavedSeq || data.seq > draftSeq ||
          !Number.isInteger(data.count) || data.count < 0 || data.count > 100 ||
          (data.seq === draftSeq && data.count !== codes.length)) return;
      draftSavedSeq=data.seq; draftSavedCount=data.count;
      if (draftSavedSeq===draftSeq) clearTimeout(draftRetryTimer);
      renderDraftStatus();
      return;
    }
    if (data.type === 'jan-draft-optin') {
      if (Reflect.ownKeys(data).length !== 2 || !startAuthorized || everScanned || sending || draftOptIn) return;
      draftOptIn=true; renderDraftStatus(); return;
    }
    if (data.type === 'jan-owner-optin') {
      if (!startAuthorized || everScanned || sending || ownerLabels ||
          Reflect.ownKeys(data).length !== 4 || !Object.hasOwn(data,'labels') || !Object.hasOwn(data,'initial') ||
          !Array.isArray(data.labels) || data.labels.length !== 2 || Reflect.ownKeys(data.labels).length !== 3 ||
          ![0,1].includes(data.initial) ||
          !Array.from(data.labels).every(label => typeof label === 'string' && label.length > 0 &&
            label.length <= 20 && label === label.trim() && !/[\x00-\x1f\x7f]/.test(label)) ||
          data.labels[0] === data.labels[1]) return;
      ownerLabels = data.labels.slice();
      ownerSlot = data.initial;
      el('ownerPanel').hidden=false;
      render();
      return;
    }
    if (Reflect.ownKeys(data).length !== 2) return;
    // A manual attempt also consumes the session's opportunity to auto-start.
    if (data.type === 'jan-start' && activation === 'waiting' && !sending) {
      activation = 'auto';
      startAuthorized = true;
      syncCamera();
      return;
    }
    if (data.type === 'jan-photo-optin' && startAuthorized && !everScanned && !sending && !photoOptIn) {
      photoOptIn = photoEnabled = true;
      el('photoOff').checked = false;
      el('photoNote').hidden = false;
      return;
    }
    if (!sending || !codes.length || data.type !== 'jan-received') return;
    sentCount = codes.length;
    acknowledged = true;
    status('登録画面に読み取り内容を渡しました。まだ未登録です。自動で閉じない場合は、このタブを閉じて元の画面で登録を確定してください。');
    codes.length = 0;
    duplicateCandidate = null;
    owners.length = 0;
    ownerLabels = null;
    el('ownerPanel').hidden=true;
    el('owner0').textContent=el('owner1').textContent='';
    el('more').textContent='同じ商品をもう1個';
    photos.clear();
    photoMissing.clear();
    frozenBatch = null;
    draftSnapshot = null;
    clearTimeout(draftRetryTimer);
    el('list').replaceChildren();
    render();
    try { caller.focus(); } catch (_) {}
    try { window.close(); } catch (_) { /* manual switch instructions remain */ }
  });
  el('closeTab').onclick = event => {
    if (!acknowledged || event?.isTrusted !== true) return;
    try { window.close(); } catch (_) {}
  };
  window.addEventListener('beforeunload', event => {
    if (codes.length) { event.preventDefault(); event.returnValue = true; }
  });
  syncCamera();
  // A legacy caller may ignore this message; manual start remains available.
  try { caller.postMessage({ type:'jan-ready', nonce }, origin); } catch (_) { /* manual fallback */ }
})();
