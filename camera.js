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
  const codes = [];
  let held = '', sending = false, audio;
  let session, activation = 'waiting', pageHidden = false, disconnected = false;

  function validJan(code) {
    if (typeof code !== 'string' || !/^(?:\d{8}|\d{13})$/.test(code)) return false;
    return [...code].reverse().reduce((sum, n, i) => sum + n * (i % 2 ? 3 : 1), 0) % 10 === 0;
  }

  function render() {
    el('count').textContent = codes.length + ' 個';
    el('edit').hidden = sending || !codes.length;
    el('more').disabled = codes.length >= 100;
    el('send').hidden = !codes.length;
    el('send').textContent = sending ? '登録内容を再送' : '登録内容を確認（' + codes.length + '個）';
  }

  function add(code) {
    if (sending || codes.length >= 100 || !validJan(code)) return;
    const row = document.createElement('li');
    row.textContent = code;
    el('list').prepend(row);
    codes.push(code);
    render();
    status(codes.length === 100 ? '100個読み取り済み（未登録）。登録内容を確認してください。' : code + ' を読み取りました（未登録）。');
    if (audio?.state === 'running') {
      const tone = audio.createOscillator(), gain = audio.createGain();
      tone.frequency.value = 880;
      gain.gain.value = 0.08;
      tone.connect(gain).connect(audio.destination);
      tone.start();
      tone.stop(audio.currentTime + 0.1);
    }
  }

  el('more').onclick = () => add(codes[codes.length - 1]);
  el('undo').onclick = () => {
    if (sending || !codes.length) return;
    status(codes.pop() + ' を取り消しました。');
    el('list').firstChild.remove();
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
    const current = { live:false, cancelled:false };
    session = current;
    el('start').hidden = true;
    status('カメラを起動中…');
    const container = el('reader');
    const restore = observePlayback(container, current);
    checkPreview(current);
    try {
      const formats = Html5QrcodeSupportedFormats;
      current.reader = new Html5Qrcode('reader', {
        formatsToSupport:[formats.EAN_8, formats.EAN_13], useBarCodeDetectorIfSupported:false
      });
      await current.reader.start({ facingMode:'environment' }, { fps:10, disableFlip:true, qrbox:scanBox }, code => {
        if (!current.live || !canScan() || current.video?.paused ||
            held === code || !validJan(code) || codes.length >= 100) return;
        held = code;
        add(code);
      });
    } catch (_) {
      clearTimeout(current.check);
      clearTimeout(current.timeout);
      stopTracks(current.video || container.querySelector('video'));
      session = null;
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
    status('枠の中央にバーコード全体を横向きに入れてください。ピントが合わない場合は少し離してください。');
  }

  el('start').onclick = event => {
    if (event?.isTrusted !== true || session || activation === 'auto' || !canScan()) return;
    activation = 'manual';
    return startCamera();
  };
  document.addEventListener('visibilitychange', syncCamera);
  window.addEventListener('pagehide', () => { pageHidden = true; syncCamera(); });
  window.addEventListener('pageshow', () => { pageHidden = false; syncCamera(); });

  el('send').onclick = () => {
    if (!codes.length) return;
    if (!sending) {
      sending = true;
      el('start').hidden = true;
      syncCamera();
      render();
    }
    status('読み取り完了。登録画面のタブに切り替えて、登録内容を確認してください。まだ登録されていません。');
    if (!hasCaller()) return status('元の画面に送信できません。下の一覧を確認してください。');
    caller.postMessage({ type:'jan-batch', nonce, codes }, origin);
    caller.focus();
  };

  window.addEventListener('message', event => {
    const data = event.data;
    if (event.isTrusted !== true || event.source !== caller || event.origin !== origin ||
        !hasCaller() || data?.nonce !== nonce || !Object.hasOwn(data, 'nonce') ||
        !Object.hasOwn(data, 'type') || Reflect.ownKeys(data).length !== 2) return;
    // A manual attempt also consumes the session's opportunity to auto-start.
    if (data.type === 'jan-start' && activation === 'waiting' && !sending) {
      activation = 'auto';
      syncCamera();
      return;
    }
    if (!sending || !codes.length || data.type !== 'jan-received') return;
    status('読み取り内容を送りました。登録画面で品名を確認し、登録を確定してください。');
    el('send').hidden = true;
    codes.length = 0;
    el('list').replaceChildren();
    window.close();
  });
  window.addEventListener('beforeunload', event => {
    if (codes.length) { event.preventDefault(); event.returnValue = true; }
  });
  syncCamera();
  // A legacy caller may ignore this message; manual start remains available.
  try { caller.postMessage({ type:'jan-ready', nonce }, origin); } catch (_) { /* manual fallback */ }
})();
