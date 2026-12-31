'use strict';

// Pinned self-hosted ZXing-C++ reader. No CDN fallback, network, or image storage.
(() => {
  if (!window.ZXingWASM || typeof window.loftZXingBinary !== 'string' ||
      typeof WebAssembly !== 'object') return;
  let preparation;
  function prepare() {
    if (!preparation) {
      const bytes = Uint8Array.from(atob(window.loftZXingBinary), ch => ch.charCodeAt(0));
      preparation = Promise.resolve(ZXingWASM.prepareZXingModule({
        overrides:{ wasmBinary:bytes, locateFile:() => 'zxing-reader.wasm' },
        fireImmediately:true
      }));
    }
    return preparation;
  }

  function withDeadline(promise, timeout) {
    let timer;
    return Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('reader timeout')), timeout);
    })]).finally(() => clearTimeout(timer));
  }

  class HDReader {
    constructor(id, failed, evidenceEpoch, ownerEpoch) {
      this.container = document.getElementById(id);
      this.failed = failed;
      this.evidenceEpoch = evidenceEpoch;
      this.ownerEpoch = ownerEpoch;
      this.cancelled = false;
    }
    async start(_, config, success) {
      this.success = success;
      let stream;
      try {
        // Start the camera before waiting on WASM; retain permission behavior.
        stream = await navigator.mediaDevices.getUserMedia({audio:false,video:config.videoConstraints});
        this.stream = stream;
        if (this.cancelled) throw new Error('camera cancelled');
        this.container.replaceChildren();
        const video = document.createElement('video');
        this.video = video;
        video.muted = true;
        video.playsInline = true;
        video.autoplay = true;
        video.style.width = '100%';
        video.style.display = 'block';
        const frame = document.createElement('div');
        frame.className = 'hdFrame';
        frame.setAttribute('aria-hidden','true');
        this.container.append(video,frame);
        video.srcObject = stream;
        // The controller observes play() rejection and handles lifecycle.
        video.play();
        this.canvas = document.createElement('canvas');
        this.context = this.canvas.getContext('2d',{willReadFrequently:true});
        if (!this.context) throw new Error('canvas unavailable');
        this.misses = 0;
        this.timer = setTimeout(async () => {
          try { await withDeadline(prepare(), 5000); if (!this.cancelled) this.scan(); }
          catch (_) { if (!this.cancelled) this.failed(); }
        }, 0);
      } catch (error) {
        stream?.getTracks().forEach(track => track.stop());
        throw error;
      }
    }
    async scan() {
      if (this.cancelled) return;
      try {
        const video = this.video;
        if (video.readyState >= 2 && !video.paused && video.videoWidth >= 100 && video.videoHeight >= 100) {
          const capturedOwnerEpoch = this.ownerEpoch?.();
          const w = Math.floor(video.videoWidth*.92), h = Math.floor(video.videoHeight*.62);
          const x = Math.floor((video.videoWidth-w)/2), y = Math.floor((video.videoHeight-h)/2);
          const scale = Math.min(1,960/w,950/h);
          const dw = Math.floor(w*scale), dh = Math.floor(h*scale);
          if (this.canvas.width !== dw || this.canvas.height !== dh) {
            this.canvas.width = dw; this.canvas.height = dh;
          }
          // Snapshot a single expanded frame before async decode, then derive
          // the decoding pixels from that exact, immutable-for-this-call image.
          // No extra canvas when photo mode is disabled.
          let evidence = null;
          const epoch = this.evidenceEpoch?.();
          if (epoch != null) {
            try {
              const outerH = Math.floor(video.videoHeight*.85);
              const outerY = Math.floor((video.videoHeight-outerH)/2);
              const outerScale = Math.min(1,960/w,960/outerH);
              const fw = Math.floor(w*outerScale), fh = Math.floor(outerH*outerScale);
              const frame = this.frameCanvas ??= document.createElement('canvas');
              if (frame.width !== fw || frame.height !== fh) { frame.width=fw; frame.height=fh; }
              const context = frame.getContext('2d');
              if (!context) throw new Error('frame unavailable');
              context.drawImage(video,x,outerY,w,outerH,0,0,fw,fh);
              const sy = (y-outerY)*fh/outerH, sh = h*fh/outerH;
              this.context.drawImage(frame,0,sy,fw,sh,0,0,dw,dh);
              evidence = {canvas:frame,epoch};
            } catch (_) {
              // Keep decoding if the expanded frame cannot be captured, but
              // never associate a different frame as evidence.
              this.context.drawImage(video,x,y,w,h,0,0,dw,dh);
            }
          } else {
            if (this.frameCanvas) { this.frameCanvas.width=this.frameCanvas.height=0; this.frameCanvas=null; }
            this.context.drawImage(video,x,y,w,h,0,0,dw,dh);
          }
          const thorough = this.misses % 5 === 4;
          const image = this.context.getImageData(0,0,dw,dh);
          const options = {
            formats:['EAN8','EAN13'], tryHarder:thorough, tryRotate:thorough,
            tryInvert:false, tryDownscale:false, maxNumberOfSymbols:1,minLineCount:2
          };
          const results = await withDeadline(ZXingWASM.readBarcodes(image,options),3000);
          if (this.cancelled) return;
          let hit = results.find(result => result.isValid &&
            (result.format === 'EAN8' || result.format === 'EAN13'));
          // If the decoder found the Japanese book's lower price symbol first,
          // try finding its upper ISBN in the same frame. Other products keep
          // the single-symbol fast path and no extra work.
          if (hit?.format === 'EAN13' && /^192\d{10}$/.test(hit.text)) {
            const more = await withDeadline(ZXingWASM.readBarcodes(image,{
              ...options, tryHarder:true, maxNumberOfSymbols:3
            }),3000);
            if (this.cancelled) return;
            hit = more.find(result => result.isValid && result.format === 'EAN13' &&
              /^97[89]\d{10}$/.test(result.text)) || hit;
          }
          if (hit) { this.misses=0; this.success(hit.text,evidence,capturedOwnerEpoch); }
          else this.misses++;
        }
      } catch (_) {
        if (!this.cancelled) this.failed();
        return;
      }
      if (!this.cancelled) this.timer=setTimeout(() => this.scan(),80);
    }
    async stop() {
      this.cancelled=true;
      clearTimeout(this.timer);
      this.stream?.getTracks().forEach(track => track.stop());
      this.container.replaceChildren();
      if (this.frameCanvas) { this.frameCanvas.width=this.frameCanvas.height=0; this.frameCanvas=null; }
    }
  }
  window.LoftHDReader = HDReader;
})();
