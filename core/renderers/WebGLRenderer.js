import * as Log from "../util/logging";
import {perfLogger} from "../util/performance-logger";
import { placeOverCanvas, positionHost } from "../util/element.js";

export class WebGLRenderer {
    // Pass 1 vertex shader: flips Y for <video>/VideoFrame texture into upright FBO
    static vertexShaderSource = `
    attribute vec2 xy;
    varying highp vec2 uv;

    void main(void) {
      gl_Position = vec4(xy, 0.0, 1.0);
      uv = vec2((1.0 + xy.x) * 0.5, (1.0 - xy.y) * 0.5);
    }
  `;

    // Pass 2 vertex shader: reads upright FBO without flipping Y
    static pass2VertexShaderSource = `
    attribute vec2 xy;
    varying highp vec2 uv;

    void main(void) {
      gl_Position = vec4(xy, 0.0, 1.0);
      uv = vec2((1.0 + xy.x) * 0.5, (1.0 + xy.y) * 0.5);
    }
  `;

    // Pass 1: True 16-tap Lanczos2 (sinc(x)*sinc(x/2)) typography-grade upscaler
    // with soft anti-ringing clamp -> outputs full native Retina pixels into FBO
    static upscaleFragmentShaderSource = `
    precision highp float;
    varying highp vec2 uv;
    uniform sampler2D texture;
    uniform vec2 uTexSize;
    uniform vec2 uTexelSize;

    const float PI = 3.14159265359;

    float lanczos2(float x) {
      float ax = abs(x);
      if (ax < 1e-4) return 1.0;
      if (ax >= 2.0) return 0.0;
      float px = PI * ax;
      return (sin(px) / px) * (sin(px * 0.5) / (px * 0.5));
    }

    vec3 sampleRow(float yCoord, float xBase, vec4 wx) {
      vec3 s0 = texture2D(texture, vec2((xBase - 1.0) * uTexelSize.x, yCoord)).rgb;
      vec3 s1 = texture2D(texture, vec2((xBase      ) * uTexelSize.x, yCoord)).rgb;
      vec3 s2 = texture2D(texture, vec2((xBase + 1.0) * uTexelSize.x, yCoord)).rgb;
      vec3 s3 = texture2D(texture, vec2((xBase + 2.0) * uTexelSize.x, yCoord)).rgb;
      return s0 * wx.x + s1 * wx.y + s2 * wx.z + s3 * wx.w;
    }

    void main(void) {
      vec2 pos = uv * uTexSize - 0.5;
      vec2 base = floor(pos);
      vec2 f = pos - base;
      vec2 center = base + 0.5;

      vec4 wx = vec4(
        lanczos2(f.x + 1.0),
        lanczos2(f.x),
        lanczos2(1.0 - f.x),
        lanczos2(2.0 - f.x)
      );
      wx /= (wx.x + wx.y + wx.z + wx.w);

      vec4 wy = vec4(
        lanczos2(f.y + 1.0),
        lanczos2(f.y),
        lanczos2(1.0 - f.y),
        lanczos2(2.0 - f.y)
      );
      wy /= (wy.x + wy.y + wy.z + wy.w);

      vec3 r0 = sampleRow((center.y - 1.0) * uTexelSize.y, center.x, wx);
      vec3 r1 = sampleRow((center.y      ) * uTexelSize.y, center.x, wx);
      vec3 r2 = sampleRow((center.y + 1.0) * uTexelSize.y, center.x, wx);
      vec3 r3 = sampleRow((center.y + 2.0) * uTexelSize.y, center.x, wx);
      vec3 res = r0 * wy.x + r1 * wy.y + r2 * wy.z + r3 * wy.w;

      // Soft anti-ringing clamp against immediate 2x2 texels (preserves Lanczos punch without halos)
      vec3 n0 = texture2D(texture, vec2( center.x        * uTexelSize.x,  center.y        * uTexelSize.y)).rgb;
      vec3 n1 = texture2D(texture, vec2((center.x + 1.0) * uTexelSize.x,  center.y        * uTexelSize.y)).rgb;
      vec3 n2 = texture2D(texture, vec2( center.x        * uTexelSize.x, (center.y + 1.0) * uTexelSize.y)).rgb;
      vec3 n3 = texture2D(texture, vec2((center.x + 1.0) * uTexelSize.x, (center.y + 1.0) * uTexelSize.y)).rgb;
      vec3 mn = min(min(n0, n1), min(n2, n3));
      vec3 mx = max(max(n0, n1), max(n2, n3));
      vec3 margin = (mx - mn) * 0.16;
      res = clamp(res, max(vec3(0.0), mn - margin), min(vec3(1.0), mx + margin));

      gl_FragColor = vec4(res, 1.0);
    }
  `;

    // Pass 2: Dual-Scale (3x3 Fine + 5x5 Stroke) Luminance-Guided AMD FidelityFX RCAS
    // Pulls soft H.264 4:2:0 glyphs into crisp native-Retina strokes with zero color fringing or noise
    static fragmentShaderSource = `
    precision highp float;
    varying highp vec2 uv;
    uniform sampler2D texture;
    uniform vec2 uTexelSize;

    float luma(vec3 c) {
      return dot(c, vec3(0.299, 0.587, 0.114));
    }

    void main(void) {
      vec3 c  = texture2D(texture, uv).rgb;

      // Fine 3x3 ring (1 physical Retina pixel)
      float lc  = luma(c);
      float ln  = luma(texture2D(texture, uv + vec2( 0.0,         -uTexelSize.y)).rgb);
      float ls  = luma(texture2D(texture, uv + vec2( 0.0,          uTexelSize.y)).rgb);
      float lw  = luma(texture2D(texture, uv + vec2(-uTexelSize.x,  0.0        )).rgb);
      float le  = luma(texture2D(texture, uv + vec2( uTexelSize.x,  0.0        )).rgb);
      float lnw = luma(texture2D(texture, uv + vec2(-uTexelSize.x, -uTexelSize.y)).rgb);
      float lne = luma(texture2D(texture, uv + vec2( uTexelSize.x, -uTexelSize.y)).rgb);
      float lsw = luma(texture2D(texture, uv + vec2(-uTexelSize.x,  uTexelSize.y)).rgb);
      float lse = luma(texture2D(texture, uv + vec2( uTexelSize.x,  uTexelSize.y)).rgb);

      // Structure 5x5 outer ring (2 physical Retina pixels -> tightens 2px Retina glyph stems)
      vec2 t2 = uTexelSize * 2.0;
      float ln2 = luma(texture2D(texture, uv + vec2( 0.0,  -t2.y)).rgb);
      float ls2 = luma(texture2D(texture, uv + vec2( 0.0,   t2.y)).rgb);
      float lw2 = luma(texture2D(texture, uv + vec2(-t2.x,  0.0 )).rgb);
      float le2 = luma(texture2D(texture, uv + vec2( t2.x,  0.0 )).rgb);

      float mn4 = min(lc, min(min(ln, ls), min(lw, le)));
      float mx4 = max(lc, max(max(ln, ls), max(lw, le)));
      float mn8 = min(mn4, min(min(lnw, lne), min(lsw, lse)));
      float mx8 = max(mx4, max(max(lnw, lne), max(lsw, lse)));

      // RCAS adaptive amplitude + flat-background noise gate
      float amp = sqrt(clamp(min(mn4, 1.0 - mx4) / max(mx4, 1e-4), 0.0, 1.0));
      float contrast = mx8 - mn8;
      float edgeGate = smoothstep(0.015, 0.065, contrast);

      // Fine isotropic detail (cardinal 1.0 + diagonal 0.4) + secondary 2px stroke tightening
      float avgFine = (ln + ls + lw + le + 0.4 * (lnw + lne + lsw + lse)) / 5.6;
      float avgWide = (ln2 + ls2 + lw2 + le2) * 0.25;
      float detailFine = lc - avgFine;
      float detailWide = lc - avgWide;

      // Strong crisp stroke restoration tuned for M3 Pro Retina text, strictly anti-ringing clamped
      float gainFine = (1.10 + 1.55 * amp) * edgeGate;
      float gainWide = (0.28 + 0.35 * amp) * edgeGate;
      float sharpened = lc + detailFine * gainFine + detailWide * gainWide;

      // Anti-ringing clamp prevents white halos while allowing crisp edge snap
      float targetL = clamp(sharpened, max(0.0, mn8 - 0.045), min(1.0, mx8 + 0.045));

      vec3 outC = clamp(c + vec3(targetL - lc), 0.0, 1.0);
      gl_FragColor = vec4(outC, 1.0);
    }
  `;

    constructor(canvas2D, gl, webglCanvas) {
        this._canvas2D = canvas2D;
        this.gl = gl;
        this.isWebGL = true;
        this._webglCanvas = webglCanvas;
        this._lastWidth = 0;
        this._lastHeight = 0;
        this._isWebGL2 = gl instanceof WebGL2RenderingContext;

        // Dedicated watermark canvas above WebGL canvas (z-index: 2) so the
        // watermark is always visible regardless of video content on the 2D canvas
        this._watermarkCanvas = document.createElement('canvas');
        this._watermarkCanvas.width = 0;
        this._watermarkCanvas.height = 0;
        this._watermarkCanvas.style.position = 'absolute';
        this._watermarkCanvas.style.left = '0';
        this._watermarkCanvas.style.top = '0';
        this._watermarkCanvas.style.pointerEvents = 'none';
        this._watermarkCanvas.style.zIndex = '3';
        this._watermarkCanvas.style.width = '0px';
        this._watermarkCanvas.style.height = '0px';
        this._watermarkCtx = this._watermarkCanvas.getContext('2d');
        const host = webglCanvas.parentNode;
        if (host) {
            // Both overlays are placed in canvas coordinates within the host,
            // so the host has to be positioned (see _placeOverlays)
            positionHost(host);
            host.appendChild(this._watermarkCanvas);
            this._overlayObserver = new ResizeObserver(() => this._placeOverlays());
            this._overlayObserver.observe(host);
            this._overlayObserver.observe(canvas2D._target);
        }

        this._logWebGLInfo(gl);
        this._initShaders(gl);
        this._initGeometry(gl);
        this._initTexture(gl);
        this._configureGLState(gl, webglCanvas);
    }

    _logWebGLInfo(gl) {
        Log.Info("WebGL Renderer Initialized");
        Log.Info(`WebGL Version: ${gl.getParameter(gl.VERSION)}`);
        Log.Info(`WebGL2: ${this._isWebGL2}`);
        Log.Info(`WebGL Color: ${gl.getParameter(gl.RED_BITS)}, ${gl.getParameter(gl.GREEN_BITS)}, ${gl.getParameter(gl.BLUE_BITS)}, ${gl.getParameter(gl.ALPHA_BITS)}`);
        Log.Info(`WebGL Depth: ${gl.getParameter(gl.DEPTH_BITS)}, Stencil: ${gl.getParameter(gl.STENCIL_BITS)}`);
        Log.Info(`WebGL GLSL Version: ${gl.getParameter(gl.SHADING_LANGUAGE_VERSION)}`);
        Log.Info(`WebGL Vendor: ${gl.getParameter(gl.VENDOR)}`);
        Log.Info(`WebGL Renderer: ${gl.getParameter(gl.RENDERER)}`);
        Log.Info(`WebGL Max Texture Size: ${gl.getParameter(gl.MAX_TEXTURE_SIZE)}`);
        Log.Info(`WebGL Max Vertex Attrib: ${gl.getParameter(gl.MAX_VERTEX_ATTRIBS)}`);
        Log.Info(`WebGL Extensions: ${gl.getSupportedExtensions()}`);
    }

    _linkProgram(gl, vsSrc, fsSrc) {
        const vs = this._compileShader(gl, gl.VERTEX_SHADER, vsSrc);
        const fs = this._compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
        const prog = gl.createProgram();
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
            const errorLog = gl.getProgramInfoLog(prog);
            throw new Error(`Shader program linking failed: ${errorLog}`);
        }
        return prog;
    }

    _initShaders(gl) {
        // Pass 1: Catmull-Rom Bicubic upscaler -> native Retina FBO
        this._upscaleProgram = this._linkProgram(
            gl,
            WebGLRenderer.vertexShaderSource,
            WebGLRenderer.upscaleFragmentShaderSource
        );
        this._upscaleXyLoc = gl.getAttribLocation(this._upscaleProgram, "xy");
        this._upscaleTexSizeLoc = gl.getUniformLocation(this._upscaleProgram, 'uTexSize');
        this._upscaleTexelLoc = gl.getUniformLocation(this._upscaleProgram, 'uTexelSize');

        // Pass 2: Native Retina 9-tap Luma RCAS sharpener -> screen
        this.shaderProgram = this._linkProgram(
            gl,
            WebGLRenderer.pass2VertexShaderSource,
            WebGLRenderer.fragmentShaderSource
        );
        this._sharpenXyLoc = gl.getAttribLocation(this.shaderProgram, "xy");
        this._texelLoc = gl.getUniformLocation(this.shaderProgram, 'uTexelSize');

        this._fbo = null;
        this._fboTexture = null;
        this._fboWidth = 0;
        this._fboHeight = 0;

        gl.useProgram(this.shaderProgram);
    }

    _ensureFbo(gl, width, height) {
        if (this._fbo && this._fboWidth === width && this._fboHeight === height) {
            return true;
        }
        if (this._fboTexture) {
            gl.deleteTexture(this._fboTexture);
            this._fboTexture = null;
        }
        if (this._fbo) {
            gl.deleteFramebuffer(this._fbo);
            this._fbo = null;
        }

        const fboTex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, fboTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

        const fbo = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fboTex, 0);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.bindTexture(gl.TEXTURE_2D, this._texture);

        if (status !== gl.FRAMEBUFFER_COMPLETE) {
            gl.deleteTexture(fboTex);
            gl.deleteFramebuffer(fbo);
            return false;
        }

        this._fbo = fbo;
        this._fboTexture = fboTex;
        this._fboWidth = width;
        this._fboHeight = height;
        return true;
    }

    _initGeometry(gl) {
        // Reusable vertex buffer
        const vertices = new Float32Array([
            -1.0, -1.0,
            -1.0, +1.0,
            +1.0, +1.0,
            +1.0, -1.0
        ]);

        this._vertexBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this._vertexBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);

        const xyLocation = gl.getAttribLocation(this.shaderProgram, "xy");
        gl.vertexAttribPointer(xyLocation, 2, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(xyLocation);

        // Cache attribute location for potential future use
        this._xyLocation = xyLocation;
    }

    _initTexture(gl) {
        this._texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this._texture);

        // Use NEAREST for pixel-perfect rendering if applicable, or LINEAR for smoothing
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }

    _configureGLState(gl, webglCanvas) {
        // Disable unnecessary features
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.STENCIL_TEST);
        gl.disable(gl.DITHER);
        gl.disable(gl.BLEND);

        // Set initial viewport
        gl.viewport(0, 0, webglCanvas.width, webglCanvas.height);
    }

    // Getters/Setters with minimal overhead
    get width() {
        return this._canvas2D.width;
    }

    get height() {
        return this._canvas2D.height;
    }

    get enableCanvasBuffer() {
        return this._canvas2D.enableCanvasBuffer;
    }

    set enableCanvasBuffer(value) {
        this._canvas2D.enableCanvasBuffer = value;
    }

    get antiAliasing() {
        return this._canvas2D.antiAliasing;
    }

    set antiAliasing(value) {
        this._canvas2D.antiAliasing = value;
    }

    get transparentOverlayImg() {
        return this._canvas2D.transparentOverlayImg;
    }

    set transparentOverlayImg(value) {
        this._canvas2D.transparentOverlayImg = value;
        this._canvas2D.enableCanvasBuffer = true;
    }

    get transparentOverlayRect() {
        return this._canvas2D.transparentOverlayRect;
    }

    set transparentOverlayRect(value) {
        this._canvas2D.transparentOverlayRect = value;
    }

    _compileShader(gl, type, source) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);

        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
            const shaderType = type === gl.VERTEX_SHADER ? "Vertex" : "Fragment";
            const errorLog = gl.getShaderInfoLog(shader);
            gl.deleteShader(shader);
            throw new Error(`${shaderType} shader compilation failed: ${errorLog}`);
        }

        return shader;
    }

    // Delegate methods
    drawTransparentOverlayImg() {
        const img = this._canvas2D.transparentOverlayImg;
        const rect = this._canvas2D.transparentOverlayRect;
        const target = this._canvas2D._target;
        if (!img || !rect) {
            if (this._watermarkCtx && target) {
                this._watermarkCtx.clearRect(0, 0, target.width, target.height);
            }
            return;
        }

        const fbWidth = target.width;
        const fbHeight = target.height;
        if (this._watermarkCanvas.width !== fbWidth || this._watermarkCanvas.height !== fbHeight) {
            this._watermarkCanvas.width = fbWidth;
            this._watermarkCanvas.height = fbHeight;
        }
        // Keep the overlay on the target canvas on every draw so it is visible
        // even if drawTransparentOverlayImg runs before any resize/rescale.
        this._placeOverlays();
        this._watermarkCtx.clearRect(0, 0, fbWidth, fbHeight);
        if (img.width !== rect.width || img.height !== rect.height) {
            this._watermarkCtx.drawImage(img, rect.x, rect.y, rect.width, rect.height);
        } else {
            this._watermarkCtx.drawImage(img, rect.x, rect.y);
        }
    }

    viewportChangeSize(width, height) {
        const result = this._canvas2D.viewportChangeSize(width, height);
        this._placeOverlays();
        return result;
    }

    rescale(factor, width, height, serverWidth, serverHeight, viewPortWidth) {
        this._canvas2D.rescale(factor, width, height, serverWidth, serverHeight, viewPortWidth);
        this._placeOverlays();
    }

    // The WebGL frame canvas and the watermark canvas both cover the target
    // canvas exactly, wherever it sits in the host (centered, panned, scrolled)
    _placeOverlays() {
        const target = this._canvas2D?._target;
        if (!target || !target.parentNode) return;
        placeOverCanvas(this._webglCanvas, target, target.parentNode);
        placeOverCanvas(this._watermarkCanvas, target, target.parentNode);
    }

    resize(width, height, screens) {
        this._canvas2D.resize(width, height, screens);
    }

    blitImage(x, y, width, height, arr, offset) {
        this._canvas2D.blitImage(x, y, width, height, arr, offset);
    }

    blitQoi(arr, x, y) {
        this._setVideoOverlayVisible(false);
        this._canvas2D.blitQoi(arr, x, y);
    }

    clearRect(x, y, width, height) {
        this._setVideoOverlayVisible(false);
        this._canvas2D.clearRect(x, y, width, height);
    }

    copyImage(oldX, oldY, newX, newY, w, h) {
        this._setVideoOverlayVisible(false);
        this._canvas2D.copyImage(oldX, oldY, newX, newY, w, h);
    }

    hideVideoOverlay() {
        this._setVideoOverlayVisible(false);
    }

    _setVideoOverlayVisible(visible) {
        if (!this._webglCanvas) return;
        const want = visible ? '' : 'none';
        if (this._webglCanvas.style.display !== want) {
            this._webglCanvas.style.display = want;
        }
    }

    drawImage(img, x, y, w, h) {
        this._setVideoOverlayVisible(false);
        this._canvas2D.drawImage(img, x, y, w, h);
    }

    drawVideoFrame(frame, x, y, w, h) {
        const renderStart = perfLogger.start('webglRender');

        this._setVideoOverlayVisible(true);
        const gl = this.gl;
        const tg = this._canvas2D._target;
        const fbWidth = tg.width;
        const fbHeight = tg.height;
        const dpr = window.devicePixelRatio || 1;
        const cw = parseFloat(tg.style.width) || tg.clientWidth || fbWidth;
        const ch = parseFloat(tg.style.height) || tg.clientHeight || fbHeight;
        const pw = Math.max(fbWidth, Math.round(cw * dpr));
        const ph = Math.max(fbHeight, Math.round(ch * dpr));

        // Resize WebGL canvas to native Retina physical pixels only when backing dimensions change
        if (this._lastWidth !== pw || this._lastHeight !== ph) {
            this._resizeWebGLCanvas(pw, ph);
        }

        const texW = Math.max(1, frame.videoWidth || frame.displayWidth || frame.codedWidth || w);
        const texH = Math.max(1, frame.videoHeight || frame.displayHeight || frame.codedHeight || h);

        const sx = pw / Math.max(1, fbWidth);
        const sy = ph / Math.max(1, fbHeight);
        const glY = fbHeight - y - h;
        const vx = Math.round(x * sx);
        const vy = Math.round(glY * sy);
        const vw = Math.max(1, Math.round(w * sx));
        const vh = Math.max(1, Math.round(h * sy));

        // Upload frame to source texture (GPU operation)
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this._texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);

        gl.bindBuffer(gl.ARRAY_BUFFER, this._vertexBuffer);

        if (this._ensureFbo(gl, pw, ph)) {
            // Pass 1: Catmull-Rom Bicubic upscale into native Retina FBO
            gl.bindFramebuffer(gl.FRAMEBUFFER, this._fbo);
            gl.viewport(vx, vy, vw, vh);
            gl.useProgram(this._upscaleProgram);
            gl.enableVertexAttribArray(this._upscaleXyLoc);
            gl.vertexAttribPointer(this._upscaleXyLoc, 2, gl.FLOAT, false, 0, 0);
            gl.uniform2f(this._upscaleTexSizeLoc, texW, texH);
            gl.uniform2f(this._upscaleTexelLoc, 1.0 / texW, 1.0 / texH);
            gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);

            // Pass 2: Native Retina 9-tap Luma RCAS sharpening -> screen
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(0, 0, pw, ph);
            gl.bindTexture(gl.TEXTURE_2D, this._fboTexture);
            gl.useProgram(this.shaderProgram);
            gl.enableVertexAttribArray(this._sharpenXyLoc);
            gl.vertexAttribPointer(this._sharpenXyLoc, 2, gl.FLOAT, false, 0, 0);
            gl.uniform2f(this._texelLoc, 1.0 / Math.max(1, pw), 1.0 / Math.max(1, ph));
            gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);
        } else {
            // Single-pass fallback if FBO allocation is unsupported
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(vx, vy, vw, vh);
            gl.useProgram(this._upscaleProgram);
            gl.enableVertexAttribArray(this._upscaleXyLoc);
            gl.vertexAttribPointer(this._upscaleXyLoc, 2, gl.FLOAT, false, 0, 0);
            gl.uniform2f(this._upscaleTexSizeLoc, texW, texH);
            gl.uniform2f(this._upscaleTexelLoc, 1.0 / texW, 1.0 / texH);
            gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);
        }

        // Ensure WebGL canvas sits above WebRTC <video> layer (zIndex: 1) when active
        if (this._webglCanvas.style.zIndex !== '2') {
            this._webglCanvas.style.zIndex = '2';
        }

        // Close WebCodecs VideoFrame (HTMLVideoElement has no close())
        if (typeof frame.close === 'function') {
            frame.close();
        }

        perfLogger.end('webglRender', renderStart);
    }

    _resizeWebGLCanvas(fbWidth, fbHeight) {
        this._webglCanvas.width = fbWidth;
        this._webglCanvas.height = fbHeight;

        // Match the target canvas box and position
        this._placeOverlays();

        // Update viewport
        this.gl.viewport(0, 0, fbWidth, fbHeight);

        // Cache dimensions
        this._lastWidth = fbWidth;
        this._lastHeight = fbHeight;
    }

    fillRect(x, y, width, height, color) {
        this._canvas2D.fillRect(x, y, width, height, color);
    }

    _writeCtxBuffer() {
        this._canvas2D._writeCtxBuffer();
    }

    dispose() {
        const gl = this.gl;

        if (this._overlayObserver) {
            this._overlayObserver.disconnect();
            this._overlayObserver = null;
        }

        // Clean up WebGL resources
        if (this._texture) {
            gl.deleteTexture(this._texture);
            this._texture = null;
        }

        if (this._vertexBuffer) {
            gl.deleteBuffer(this._vertexBuffer);
            this._vertexBuffer = null;
        }

        if (this._fboTexture) {
            gl.deleteTexture(this._fboTexture);
            this._fboTexture = null;
        }
        if (this._fbo) {
            gl.deleteFramebuffer(this._fbo);
            this._fbo = null;
        }
        if (this._upscaleProgram) {
            gl.deleteProgram(this._upscaleProgram);
            this._upscaleProgram = null;
        }
        if (this.shaderProgram) {
            gl.deleteProgram(this.shaderProgram);
            this.shaderProgram = null;
        }

        // Remove WebGL canvas from DOM
        if (this._webglCanvas?.parentNode) {
            this._webglCanvas.parentNode.removeChild(this._webglCanvas);
        }

        // Remove watermark canvas from DOM
        if (this._watermarkCanvas?.parentNode) {
            this._watermarkCanvas.parentNode.removeChild(this._watermarkCanvas);
        }

        // Dispose canvas2D
        this._canvas2D?.dispose();

        // Clear references
        this._canvas2D = null;
        this.gl = null;
        this._webglCanvas = null;
        this._watermarkCanvas = null;
        this._watermarkCtx = null;
    }
}
