import * as Log from "../util/logging";
import {perfLogger} from "../util/performance-logger";
import { placeOverCanvas, positionHost } from "../util/element.js";

export class WebGLRenderer {
    static vertexShaderSource = `
    attribute vec2 xy;
    varying highp vec2 uv;

    void main(void) {
      gl_Position = vec4(xy, 0.0, 1.0);
      uv = vec2((1.0 + xy.x) * 0.5, (1.0 - xy.y) * 0.5);
    }
  `;

    static fragmentShaderSource = `
    precision highp float;
    varying highp vec2 uv;
    uniform sampler2D texture;
    uniform vec2 uTexelSize;

    void main(void) {
      vec3 c = texture2D(texture, uv).rgb;
      vec3 n = texture2D(texture, uv + vec2(0.0, -uTexelSize.y)).rgb;
      vec3 s = texture2D(texture, uv + vec2(0.0,  uTexelSize.y)).rgb;
      vec3 w = texture2D(texture, uv + vec2(-uTexelSize.x, 0.0)).rgb;
      vec3 e = texture2D(texture, uv + vec2( uTexelSize.x, 0.0)).rgb;
      vec3 mn = min(c, min(min(n, s), min(w, e)));
      vec3 mx = max(c, max(max(n, s), max(w, e)));
      vec3 amp = sqrt(clamp(min(mn, 2.0 - mx) / max(mx, vec3(1e-5)), 0.0, 1.0));
      vec3 wgt = amp * (-1.0 / 6.2);
      vec3 outC = (c + (n + s + w + e) * wgt) / (1.0 + 4.0 * wgt);
      gl_FragColor = vec4(clamp(outC, 0.0, 1.0), 1.0);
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

    _initShaders(gl) {
        const vertexShader = this._compileShader(gl, gl.VERTEX_SHADER, WebGLRenderer.vertexShaderSource);
        const fragmentShader = this._compileShader(gl, gl.FRAGMENT_SHADER, WebGLRenderer.fragmentShaderSource);

        this.shaderProgram = gl.createProgram();
        gl.attachShader(this.shaderProgram, vertexShader);
        gl.attachShader(this.shaderProgram, fragmentShader);
        gl.linkProgram(this.shaderProgram);

        if (!gl.getProgramParameter(this.shaderProgram, gl.LINK_STATUS)) {
            const errorLog = gl.getProgramInfoLog(this.shaderProgram);
            throw new Error(`Shader program linking failed: ${errorLog}`);
        }

        gl.useProgram(this.shaderProgram);
        this._texelLoc = gl.getUniformLocation(this.shaderProgram, 'uTexelSize');

        // Clean up shaders after linking
        gl.deleteShader(vertexShader);
        gl.deleteShader(fragmentShader);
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

        // Upload frame to texture (GPU operation)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
        if (this._texelLoc) {
            const texW = frame.videoWidth || frame.displayWidth || frame.codedWidth || w;
            const texH = frame.videoHeight || frame.displayHeight || frame.codedHeight || h;
            gl.uniform2f(this._texelLoc, 1.0 / Math.max(1, texW), 1.0 / Math.max(1, texH));
        }

        const sx = pw / Math.max(1, fbWidth);
        const sy = ph / Math.max(1, fbHeight);
        const glY = fbHeight - y - h;
        gl.viewport(Math.round(x * sx), Math.round(glY * sy), Math.round(w * sx), Math.round(h * sy));

        // Render quad
        gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);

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
