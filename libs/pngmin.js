/* ============================================================================
 * 模块一：PNG 压缩（UPNG 同款 PCA 量化 + 原生 deflate，无 pako）
 * ----------------------------------------------------------------------------
 * 浏览器解码 RGBA → PCA 递归量化 → PNG 滤波 → CompressionStream('deflate')
 * ============================================================================ */
(function (global) {
  'use strict';

  var crcTable = null;
  function crc32(bytes) {
    if (!crcTable) {
      crcTable = new Uint32Array(256);
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        crcTable[n] = c >>> 0;
      }
    }
    var crc = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }

  function pngChunk(type, data) {
    var chunk = new Uint8Array(12 + data.length);
    var view = new DataView(chunk.buffer);
    var t0 = type.charCodeAt(0), t1 = type.charCodeAt(1), t2 = type.charCodeAt(2), t3 = type.charCodeAt(3);
    chunk[4] = t0; chunk[5] = t1; chunk[6] = t2; chunk[7] = t3;
    chunk.set(data, 8);
    var crcInput = new Uint8Array(4 + data.length);
    crcInput[0] = t0; crcInput[1] = t1; crcInput[2] = t2; crcInput[3] = t3;
    crcInput.set(data, 4);
    view.setUint32(0, data.length);
    view.setUint32(8 + data.length, crc32(crcInput));
    return chunk;
  }

  async function deflate(bytes) {
    if (typeof CompressionStream !== 'function') return null;
    try {
      var stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
      var task = new Response(stream).arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
      return await Promise.race([
        task,
        new Promise(function (resolve) { setTimeout(function () { resolve(null); }, 8000); })
      ]);
    } catch (error) {
      return null;
    }
  }

  function m4MultVec(m, v) { return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2] + m[3] * v[3], m[4] * v[0] + m[5] * v[1] + m[6] * v[2] + m[7] * v[3], m[8] * v[0] + m[9] * v[1] + m[10] * v[2] + m[11] * v[3], m[12] * v[0] + m[13] * v[1] + m[14] * v[2] + m[15] * v[3]]; }
  function m4Dot(x, y) { return x[0] * y[0] + x[1] * y[1] + x[2] * y[2] + x[3] * y[3]; }
  function m4Sml(a, y) { return [a * y[0], a * y[1], a * y[2], a * y[3]]; }
  function clamp255(v) { return Math.max(0, Math.min(255, Math.round(v))); }

  function alphaMul(rgba) { var out = new Uint8Array(rgba.length); for (var i = 0; i < rgba.length; i += 4) { var a = rgba[i + 3] / 255; out[i] = rgba[i] * a; out[i + 1] = rgba[i + 1] * a; out[i + 2] = rgba[i + 2] * a; out[i + 3] = rgba[i + 3]; } return out; }

  function qStats(nimg, i0, i1) {
    var R = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    var m = [0, 0, 0, 0];
    var N = (i1 - i0) >> 2;
    for (var i = i0; i < i1; i += 4) {
      var r = nimg[i] / 255, g = nimg[i + 1] / 255;
      var b = nimg[i + 2] / 255, a = nimg[i + 3] / 255;
      m[0] += r; m[1] += g; m[2] += b; m[3] += a;
      R[0] += r * r; R[1] += r * g; R[2] += r * b; R[3] += r * a;
      R[5] += g * g; R[6] += g * b; R[7] += g * a;
      R[10] += b * b; R[11] += b * a;
      R[15] += a * a;
    }
    R[4] = R[1]; R[8] = R[2]; R[12] = R[3];
    R[9] = R[6]; R[13] = R[7]; R[14] = R[11];
    return { R: R, m: m, N: N };
  }

  function qEstats(st) {
    var R = st.R, m = st.m, N = st.N;
    var m0 = m[0], m1 = m[1], m2 = m[2], m3 = m[3];
    var iN = N === 0 ? 0 : 1 / N;
    var Rj = [
      R[0] - m0 * m0 * iN, R[1] - m0 * m1 * iN, R[2] - m0 * m2 * iN, R[3] - m0 * m3 * iN,
      R[4] - m1 * m0 * iN, R[5] - m1 * m1 * iN, R[6] - m1 * m2 * iN, R[7] - m1 * m3 * iN,
      R[8] - m2 * m0 * iN, R[9] - m2 * m1 * iN, R[10] - m2 * m2 * iN, R[11] - m2 * m3 * iN,
      R[12] - m3 * m0 * iN, R[13] - m3 * m1 * iN, R[14] - m3 * m2 * iN, R[15] - m3 * m3 * iN
    ];
    var b = [0.5, 0.5, 0.5, 0.5], mi = 0, tmi = 0;
    if (N !== 0) {
      for (var i = 0; i < 10; i++) {
        b = m4MultVec(Rj, b);
        tmi = Math.sqrt(m4Dot(b, b));
        b = m4Sml(1 / tmi, b);
        if (Math.abs(tmi - mi) < 1e-9) break;
        mi = tmi;
      }
    }
    var q = [m0 * iN, m1 * iN, m2 * iN, m3 * iN];
    var eMq255 = m4Dot(m4Sml(255, q), b);
    var ia = q[3] < 0.001 ? 0 : 1 / q[3];
    var packed = (((clamp255(255 * q[3]) << 24) |
      (clamp255(255 * q[2] * ia) << 16) |
      (clamp255(255 * q[1] * ia) << 8) |
      clamp255(255 * q[0] * ia)) >>> 0);
    return { Cov: Rj, q: q, e: b, L: mi, eMq255: eMq255, eMq: m4Dot(b, q), rgba: packed };
  }

  function vecDot(nimg, i, e) { return nimg[i] * e[0] + nimg[i + 1] * e[1] + nimg[i + 2] * e[2] + nimg[i + 3] * e[3]; }
  function planeDst(est, r, g, b, a) { return est.e[0] * r + est.e[1] * g + est.e[2] * b + est.e[3] * a - est.eMq; }

  function splitPixels(nimg, nimg32, i0, i1, e, eMq) {
    i1 -= 4;
    while (i0 < i1) {
      while (i0 < i1 && vecDot(nimg, i0, e) <= eMq) i0 += 4;
      while (i0 < i1 && vecDot(nimg, i1, e) > eMq) i1 -= 4;
      if (i0 >= i1) break;
      var t = nimg32[i0 >> 2];
      nimg32[i0 >> 2] = nimg32[i1 >> 2];
      nimg32[i1 >> 2] = t;
      i0 += 4; i1 -= 4;
    }
    while (i0 > 0 && vecDot(nimg, i0, e) > eMq) i0 -= 4;
    return i0 + 4;
  }

  // UPNG 同款 PCA 递归分割量化（cnum=256，和 UPNG 一样允许有损）。
  function quantize(rgba, width, height, maxColors) {
    var n = width * height;
    if (!n) return { indexed: new Uint8Array(0), palette: new Uint8Array(0), alpha: new Uint8Array(0), hasAlpha: false, colors: 0 };
    var src = alphaMul(rgba);
    var nimg = new Uint8Array(src); // 分割会原地打乱像素，保留 src 供最终逐像素映射
    var nimg32 = new Uint32Array(nimg.buffer);
    var root = { i0: 0, i1: nimg.length, bst: qStats(nimg, 0, nimg.length), est: null, left: null, right: null };
    root.est = qEstats(root.bst);
    var leafs = [root];
    var ps = Math.max(1, maxColors - 1); // 保留 0 号透明索引，和 UPNG 一样
    while (leafs.length < ps) {
      var maxL = 0, mi = 0;
      for (var i = 0; i < leafs.length; i++) {
        if (leafs[i].est.L > maxL) { maxL = leafs[i].est.L; mi = i; }
      }
      if (maxL < 1e-3) break;
      var node = leafs[mi];
      var s0 = splitPixels(nimg, nimg32, node.i0, node.i1, node.est.e, node.est.eMq255);
      var ln = { i0: node.i0, i1: s0, bst: qStats(nimg, node.i0, s0), est: null, left: null, right: null };
      ln.est = qEstats(ln.bst);
      var rn = { i0: s0, i1: node.i1, bst: { R: [], m: [], N: node.bst.N - ln.bst.N }, est: null, left: null, right: null };
      for (var k = 0; k < 16; k++) rn.bst.R[k] = node.bst.R[k] - ln.bst.R[k];
      for (var k = 0; k < 4; k++) rn.bst.m[k] = node.bst.m[k] - ln.bst.m[k];
      rn.est = qEstats(rn.bst);
      node.left = ln; node.right = rn;
      leafs[mi] = ln; leafs.push(rn);
    }
    leafs.sort(function (a, b) { return b.bst.N - a.bst.N; });

    var out32 = new Uint32Array(n);
    for (var i = 0, j = 0; i < n; i++, j += 4) {
      var r = src[j] / 255, g = src[j + 1] / 255;
      var b = src[j + 2] / 255, a = src[j + 3] / 255;
      var nd = root;
      while (nd.left) nd = planeDst(nd.est, r, g, b, a) <= 0 ? nd.left : nd.right;
      out32[i] = nd.est.rgba;
    }

    var paletteList = [0];
    var cmap = { 0: 0 };
    for (var p = 0; p < leafs.length; p++) {
      var c = leafs[p].est.rgba >>> 0;
      if (cmap[c] == null) { cmap[c] = paletteList.length; paletteList.push(c); }
    }
    var indexed = new Uint8Array(n);
    for (var i = 0; i < n; i++) indexed[i] = cmap[out32[i]] || 0;

    var hasAlpha = false;
    for (var j = 3; j < rgba.length; j += 4) {
      if (rgba[j] !== 255) { hasAlpha = true; break; }
    }
    var palette = new Uint8Array(paletteList.length * 3);
    var alpha = new Uint8Array(paletteList.length);
    for (var p = 0; p < paletteList.length; p++) {
      var c = paletteList[p] >>> 0;
      palette[p * 3] = c & 255;
      palette[p * 3 + 1] = (c >>> 8) & 255;
      palette[p * 3 + 2] = (c >>> 16) & 255;
      alpha[p] = (c >>> 24) & 255;
    }
    return { indexed: indexed, palette: palette, alpha: alpha, hasAlpha: hasAlpha, colors: paletteList.length };
  }

  function paeth(a, b, c) { var p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c); }

  function filterRaw(indexed, width, height) {
    var out = new Uint8Array((width + 1) * height);
    var prev = new Uint8Array(width);
    var cur = new Uint8Array(width);
    var cand = [new Uint8Array(width), new Uint8Array(width), new Uint8Array(width),
      new Uint8Array(width), new Uint8Array(width)];
    var pos = 0;
    for (var y = 0; y < height; y++) {
      cur.set(indexed.subarray(y * width, (y + 1) * width));
      var bestType = 0, bestScore = 1e12;
      for (var t = 0; t < 5; t++) {
        var arr = cand[t];
        for (var x = 0; x < width; x++) {
          var left = x ? cur[x - 1] : 0;
          var up = prev[x];
          var upLeft = x ? prev[x - 1] : 0;
          var v;
          if (t === 0) v = cur[x];
          else if (t === 1) v = cur[x] - left;
          else if (t === 2) v = cur[x] - up;
          else if (t === 3) v = cur[x] - ((left + up) >> 1);
          else v = cur[x] - paeth(left, up, upLeft);
          arr[x] = v & 0xff;
        }
        var score = 0;
        for (var x = 0; x < width; x++) {
          var signed = arr[x] > 127 ? 256 - arr[x] : arr[x];
          score += signed;
        }
        if (score < bestScore) { bestScore = score; bestType = t; }
      }
      out[pos++] = bestType;
      out.set(cand[bestType], pos);
      pos += width;
      prev.set(cur);
    }
    return out;
  }

  async function encode(bytes, opts) {
    if (typeof CompressionStream !== 'function') return bytes;
    try {
      if (typeof createImageBitmap !== 'function') return bytes;
      var bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      var width = bitmap.width, height = bitmap.height;
      var canvas = global.document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      var ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bitmap, 0, 0);
      if (bitmap.close) bitmap.close();
      var rgba = ctx.getImageData(0, 0, width, height).data;
      var q = quantize(rgba, width, height, 256);
      var raw = filterRaw(q.indexed, width, height);
      var packed = await deflate(raw);
      if (!packed) return bytes;

      var ihdr = new Uint8Array(13);
      var dv = new DataView(ihdr.buffer);
      dv.setUint32(0, width); dv.setUint32(4, height);
      ihdr[8] = 8; ihdr[9] = 3; // 8-bit indexed
      var parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])];
      parts.push(pngChunk('IHDR', ihdr));
      parts.push(pngChunk('PLTE', q.palette));
      if (q.hasAlpha) parts.push(pngChunk('tRNS', q.alpha));
      parts.push(pngChunk('IDAT', packed));
      parts.push(pngChunk('IEND', new Uint8Array(0)));
      var total = parts.reduce(function (s, p) { return s + p.length; }, 0);
      var result = new Uint8Array(total);
      var offset = 0;
      parts.forEach(function (p) { result.set(p, offset); offset += p.length; });
      if (result.length >= bytes.length) return bytes;
      if (opts && opts.debug) {
        console.info('[htmlToPdf] UPNG 量化压缩：' + bytes.length + ' -> ' + result.length +
          ' bytes，颜色 ' + q.colors);
      }
      return result;
    } catch (error) {
      if (opts && opts.debug) console.warn('[htmlToPdf] UPNG 量化压缩失败，已使用原 PNG：', error);
      return bytes;
    }
  }

  global.pngCompress = { version: '1.0.0', encode: encode };
})(typeof window !== 'undefined' ? window : globalThis);