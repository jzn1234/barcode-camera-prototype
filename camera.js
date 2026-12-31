'use strict';

(() => {
  const caller = window.opener;
  const params = new URLSearchParams(location.hash.slice(1));
  const origin = params.get('origin'), nonce = params.get('nonce');
  history.replaceState(null, '', location.pathname);
  if (window !== window.top || !caller || caller.closed || !/^[a-f0-9]{32}$/.test(nonce) ||
      !/^https:\/\/(?:[a-z0-9][a-z0-9-]*-)?script\.googleusercontent\.com$/.test(origin)) return;

  const el = id => document.getElementById(id);
  const status = message => { el('status').textContent = message; };
  const codes = [];
  let reader, held = '', live = false, sending = false, audio;

  function validJan(code) {
    if (typeof code !== 'string' || !/^(?:\d{8}|\d{13})$/.test(code)) return false;
    return [...code].reverse().reduce((sum, n, i) => sum + n * (i % 2 ? 3 : 1), 0) % 10 === 0;
  }

  function render() {
    el('count').textContent = codes.length + ' 個';
    el('edit').hidden = sending || !codes.length;
    el('more').disabled = codes.length >= 100;
    el('send').hidden = !codes.length;
    el('send').textContent = sending ? '同じ内容を再送' : codes.length + ' 個をまとめて戻す';
  }

  function add(code) {
    if (sending || codes.length >= 100 || !validJan(code)) return;
    const row = document.createElement('li');
    row.textContent = code;
    el('list').prepend(row);
    codes.push(code);
    render();
    status(codes.length === 100 ? '上限です。まとめて戻してください。' : code + ' を追加しました。');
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

  status('バーコードを横向きに1つずつかざしてください。');
  el('start').hidden = false;
  el('start').onclick = async () => {
    el('start').disabled = true;
    status('カメラを起動中…');
    try {
      audio = new (window.AudioContext || window.webkitAudioContext)();
      audio.resume().catch(() => {});
    } catch (_) { /* 読み取り結果は画面でも表示 */ }
    try {
      const formats = Html5QrcodeSupportedFormats;
      reader = new Html5Qrcode('reader', {
        formatsToSupport:[formats.EAN_8, formats.EAN_13], useBarCodeDetectorIfSupported:false
      });
      await reader.start({ facingMode:'environment' }, { fps:6, disableFlip:true }, code => {
        if (!live || document.hidden || held === code || !validJan(code) || codes.length >= 100) return;
        held = code;
        add(code);
      });
      live = true;
      el('start').hidden = true;
      status('バーコードをかざしてください。');
    } catch (_) {
      el('start').disabled = false;
      status('カメラを使えません。元の画面に戻って写真か手入力をお試しください。');
    }
  };

  el('send').onclick = () => {
    if (!codes.length) return;
    if (!sending) {
      sending = true;
      live = false;
      reader.stop().catch(() => { /* 閉じるまで追加は無効 */ });
      render();
    }
    status('受信待ちです。この画面を残し、元のタブに戻って確認してください。届いていない場合は再送できます。');
    if (caller.closed) return status('元の画面が閉じています。下の一覧を確認してください。');
    caller.postMessage({ type:'jan-batch', nonce, codes }, origin);
    caller.focus();
  };

  window.addEventListener('message', event => {
    const data = event.data;
    if (!sending || event.source !== caller || event.origin !== origin ||
        data?.nonce !== nonce || data.type !== 'jan-received' || Object.keys(data).length !== 2) return;
    status('受信済みです。元の画面で確定してください。');
    el('send').hidden = true;
    codes.length = 0;
    el('list').replaceChildren();
    window.close();
  });
  window.addEventListener('beforeunload', event => {
    if (codes.length) { event.preventDefault(); event.returnValue = true; }
  });
})();
