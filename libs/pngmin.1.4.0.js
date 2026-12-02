/* ============================================================================
 * 模块一：PNG 压缩（256 色 PCA 量化 / 真彩色通道量化 + 抖动 + 缩放 + 原生 deflate）
 * ----------------------------------------------------------------------------
 * 索引模式：解码/缩放 → PCA 量化 → 质心微调 → 最近色/抖动 → 降位深打包 → deflate
 * 真彩模式：解码/缩放 → 通道量化/抖动 → RGB/RGBA 自适应行滤波 → deflate
 * ----------------------------------------------------------------------------
 * 调用示例（入参/出参均为 Uint8Array，返回 Promise<Uint8Array>）：
 *   const out = await pngCompress.encode(pngBytes);                                            // 默认 256 色 + 自适应 Bayer 抖动
 *   const out = await pngCompress.encode(pngBytes, { maxColors: 128, dither: 'floyd' });       // 128 色 + Floyd 误差扩散
 *   const out = await pngCompress.encode(pngBytes, { mode: 'truecolor', channelBits: 5 });     // 真彩色 5-6-5 均衡高画质
 *   const out = await pngCompress.encode(pngBytes, { mode: 'truecolor', channelBits: 6, dither: false }); // 真彩色 6-bit 超清无抖动
 *   const out = await pngCompress.encode(pngBytes, { scale: '50%', maxWidth: 1200 });          // 按比例缩放 + 限最大宽
 *
 * 可选参数 opts：
 *   mode           : 'indexed'（默认，256 色高压缩）| 'truecolor'（真彩色高画质）
 *   channelBits    : 真彩模式档位：4/'low' | 5/'medium'(默认,RGB565) | 6/'high' | 8/'lossless'
 *   maxColors      : 索引模式最大色数，2~256（默认 256）
 *   dither         : 'bayer'（默认）| 'floyd' | false / 'none'
 *   ditherStrength : 0~1，抖动强度（默认 0.65）
 *   scale          : 缩放比例，支持小数（0.5）或百分比（'50%'）
 *   width / height : 目标像素（单传一边自动等比，双传按精确尺寸）
 *   maxWidth/Height: 最大宽高限制（超限等比缩小，小图不放大）
 *   debug          : true 时在控制台输出压缩前后的体积与参数日志
 * ============================================================================ */
(function (global) {
  'use strict';

  var INV255 = 1 / 255, INV255_SQ = INV255 * INV255;
  var BAYER4 = [-0.46875, 0.03125, -0.34375, 0.15625, 0.28125, -0.21875, 0.40625, -0.09375, -0.28125, 0.21875, -0.40625, 0.09375, 0.46875, -0.03125, 0.34375, -0.15625];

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
    var chunk = new Uint8Array(12 + data.length), view = new DataView(chunk.buffer);
    chunk[4] = type.charCodeAt(0); chunk[5] = type.charCodeAt(1); chunk[6] = type.charCodeAt(2); chunk[7] = type.charCodeAt(3);
    chunk.set(data, 8);
    view.setUint32(0, data.length);
    view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
    return chunk;
  }

  async function deflate(bytes) {
    if (typeof CompressionStream !== 'function') return null;
    var timer = null;
    try {
      var stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
      var task = new Response(stream).arrayBuffer().then(function (b) { return new Uint8Array(b); }).catch(function () { return null; });
      return await Promise.race([task, new Promise(function (r) { timer = setTimeout(function () { r(null); }, 8000); })]);
    } catch (e) { return null; } finally { if (timer !== null) clearTimeout(timer); }
  }

  function m4MultVec(m, v) { return [m[0]*v[0]+m[1]*v[1]+m[2]*v[2]+m[3]*v[3], m[4]*v[0]+m[5]*v[1]+m[6]*v[2]+m[7]*v[3], m[8]*v[0]+m[9]*v[1]+m[10]*v[2]+m[11]*v[3], m[12]*v[0]+m[13]*v[1]+m[14]*v[2]+m[15]*v[3]]; }
  function m4Dot(x, y) { return x[0]*y[0] + x[1]*y[1] + x[2]*y[2] + x[3]*y[3]; }
  function m4Sml(a, y) { return [a*y[0], a*y[1], a*y[2], a*y[3]]; }
  function clamp255(v) { return v < 0 ? 0 : (v > 255 ? 255 : (v + 0.5) | 0); }
  function clampErr(v) { return v > 48 ? 48 : (v < -48 ? -48 : v); }
  function vecDot(nimg, i, e) { return nimg[i]*e[0] + nimg[i+1]*e[1] + nimg[i+2]*e[2] + nimg[i+3]*e[3]; }
  function paeth(a, b, c) { var p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c); }

  function parsePx(v) {
    var n = typeof v === 'number' ? v : (typeof v === 'string' ? parseFloat(v) : NaN);
    return isFinite(n) && n > 0 ? n : 0;
  }
  function parseScale(v) {
    if (typeof v === 'number') return isFinite(v) && v > 0 ? v : 0;
    if (typeof v === 'string') {
      var s = v.trim(), n = parseFloat(s);
      return isFinite(n) && n > 0 ? (s.charAt(s.length - 1) === '%' ? n / 100 : n) : 0;
    }
    return 0;
  }

  function resolveSize(srcW, srcH, opts) {
    var w = srcW, h = srcH;
    if (opts) {
      var sc = parseScale(opts.scale);
      if (sc > 0) { w = Math.max(1, Math.round(srcW * sc)); h = Math.max(1, Math.round(srcH * sc)); }
      var rw = parsePx(opts.width), rh = parsePx(opts.height);
      if (rw > 0 && rh > 0) { w = Math.max(1, Math.round(rw)); h = Math.max(1, Math.round(rh)); }
      else if (rw > 0) { w = Math.max(1, Math.round(rw)); h = Math.max(1, Math.round(srcH * (w / srcW))); }
      else if (rh > 0) { h = Math.max(1, Math.round(rh)); w = Math.max(1, Math.round(srcW * (h / srcH))); }
      var mw = parsePx(opts.maxWidth), mh = parsePx(opts.maxHeight), ratio = 1;
      if (mw > 0 && w > mw) ratio = Math.min(ratio, mw / w);
      if (mh > 0 && h > mh) ratio = Math.min(ratio, mh / h);
      if (ratio < 1) { w = Math.max(1, Math.round(w * ratio)); h = Math.max(1, Math.round(h * ratio)); }
    }
    return { width: w, height: h, resized: w !== srcW || h !== srcH };
  }

  // 解析真彩色通道量化档位（默认 5-6-5 均衡高画质，Alpha 最低保底 5-bit 防半透明边缘发硬）
  function resolveChannelBits(opt) {
    if (opt === 'low' || opt === 4) return { r: 4, g: 4, b: 4, a: 5, label: '4-4-4' };
    if (opt === 'high' || opt === 6) return { r: 6, g: 6, b: 6, a: 6, label: '6-6-6' };
    if (opt === 'lossless' || opt === 8) return { r: 8, g: 8, b: 8, a: 8, label: '8-8-8' };
    if (typeof opt === 'number' && isFinite(opt)) {
      var b = Math.max(2, Math.min(8, Math.round(opt)));
      if (b === 5) return { r: 5, g: 6, b: 5, a: 6, label: '5-6-5' };
      return { r: b, g: b, b: b, a: Math.max(5, b), label: b + '-' + b + '-' + b };
    }
    return { r: 5, g: 6, b: 5, a: 6, label: '5-6-5' };
  }

  function makeQuantLut(bits) {
    var levels = (1 << bits) - 1, lut = new Uint8Array(levels + 1);
    for (var i = 0; i <= levels; i++) lut[i] = Math.round((i * 255) / levels);
    return { bits: bits, levels: levels, step: 255 / levels, lut: lut };
  }
  function quantVal(v, q) {
    if (q.bits >= 8) return v < 0 ? 0 : (v > 255 ? 255 : (v + 0.5) | 0);
    if (v <= 0) return 0;
    if (v >= 255) return 255;
    return q.lut[((v * q.levels * INV255) + 0.5) | 0];
  }

  // 真彩色通道量化 + 可选 Bayer / 蛇形 Floyd-Steinberg 抖动（自动降为 RGB24 或保留 RGBA32）
  function quantizeTruecolor(rgba, width, height, bitsCfg, ditherMode, ditherStrength) {
    var n = width * height, hasAlpha = false;
    for (var i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) { hasAlpha = true; break; }
    var bpp = hasAlpha ? 4 : 3, out = new Uint8Array(n * bpp);
    var qs = [makeQuantLut(bitsCfg.r), makeQuantLut(bitsCfg.g), makeQuantLut(bitsCfg.b), makeQuantLut(bitsCfg.a)];
    var lossless = bitsCfg.r >= 8 && bitsCfg.g >= 8 && bitsCfg.b >= 8 && (!hasAlpha || bitsCfg.a >= 8);

    if (lossless || ditherMode === 'none' || ditherStrength <= 0) {
      for (var i = 0, si = 0, di = 0; i < n; i++, si += 4, di += bpp) {
        if (hasAlpha) {
          var a = lossless ? rgba[si + 3] : quantVal(rgba[si + 3], qs[3]);
          if (a === 0) { out[di] = out[di + 1] = out[di + 2] = out[di + 3] = 0; continue; }
          out[di + 3] = a;
        }
        out[di] = lossless ? rgba[si] : quantVal(rgba[si], qs[0]);
        out[di + 1] = lossless ? rgba[si + 1] : quantVal(rgba[si + 1], qs[1]);
        out[di + 2] = lossless ? rgba[si + 2] : quantVal(rgba[si + 2], qs[2]);
      }
    } else if (ditherMode === 'floyd') {
      // 蛇形 Floyd-Steinberg 误差扩散，消除单向斜纹
      var errCur = new Float32Array((width + 2) * bpp), errNxt = new Float32Array((width + 2) * bpp);
      var k7 = (7/16)*ditherStrength, k3 = (3/16)*ditherStrength, k5 = (5/16)*ditherStrength, k1 = (1/16)*ditherStrength;
      for (var y = 0; y < height; y++) {
        errNxt.fill(0);
        var rev = (y & 1) === 1, dir = rev ? -1 : 1, xStart = rev ? width - 1 : 0, xEnd = rev ? -1 : width;
        for (var x = xStart, rowOff = y * width; x !== xEnd; x += dir) {
          var idx = rowOff + x, si = idx << 2, di = idx * bpp, eo = (x + 1) * bpp;
          if (hasAlpha && rgba[si + 3] === 0) { out[di] = out[di+1] = out[di+2] = out[di+3] = 0; continue; }
          var eNext = (x + 1 + dir) * bpp, eDL = (x + 1 - dir) * bpp;
          for (var c = 0; c < bpp; c++) {
            var v = rgba[si + c] + errCur[eo + c];
            if (v < 0) v = 0; else if (v > 255) v = 255;
            var qv = quantVal(v, qs[c]);
            out[di + c] = qv;
            if (qs[c].bits >= 8) continue;
            var err = v - qv;
            if (err === 0) continue;
            errCur[eNext + c] += err * k7;
            errNxt[eDL + c] += err * k3;
            errNxt[eo + c] += err * k5;
            errNxt[eNext + c] += err * k1;
          }
          if (hasAlpha && out[di + 3] === 0) { out[di] = out[di+1] = out[di+2] = 0; }
        }
        var tmp = errCur; errCur = errNxt; errNxt = tmp;
      }
    } else {
      // Bayer 4x4 有序抖动：BAYER4 严格落在 (-0.5, 0.5)，精确色阶/纯黑/纯白零噪点
      var sr = qs[0].step * ditherStrength, sg = qs[1].step * ditherStrength, sb = qs[2].step * ditherStrength, sa = qs[3].step * ditherStrength;
      for (var y = 0; y < height; y++) {
        for (var x = 0, rowOff = y * width, by = (y & 3) << 2; x < width; x++) {
          var idx = rowOff + x, si = idx << 2, di = idx * bpp, m = BAYER4[by | (x & 3)];
          if (hasAlpha) {
            var rawA = rgba[si + 3];
            var qa = (rawA === 0 || rawA === 255) ? rawA : quantVal(rawA + m * sa, qs[3]);
            if (qa === 0) { out[di] = out[di+1] = out[di+2] = out[di+3] = 0; continue; }
            out[di + 3] = qa;
          }
          out[di] = quantVal(rgba[si] + m * sr, qs[0]);
          out[di + 1] = quantVal(rgba[si + 1] + m * sg, qs[1]);
          out[di + 2] = quantVal(rgba[si + 2] + m * sb, qs[2]);
        }
      }
    }
    return { pixels: out, bpp: bpp, colorType: hasAlpha ? 6 : 2 };
  }

  // 真彩色 PNG 逐行自适应滤波（None / Sub / Up / Average / Paeth 择优）
  function filterTruecolorRaw(pixels, width, height, bpp) {
    var stride = width * bpp, out = new Uint8Array((stride + 1) * height), pos = 0;
    var cand = [new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride)];
    for (var y = 0; y < height; y++) {
      var curOff = y * stride, prevOff = curOff - stride, bestType = 0, bestScore = 1e12;
      for (var t = 0; t < 5; t++) {
        var arr = cand[t], score = 0;
        for (var x = 0; x < stride; x++) {
          var cur = pixels[curOff + x], v;
          if (t === 0) v = cur;
          else if (t === 1) v = cur - (x >= bpp ? pixels[curOff + x - bpp] : 0);
          else if (t === 2) v = cur - (y > 0 ? pixels[prevOff + x] : 0);
          else if (t === 3) {
            var l = x >= bpp ? pixels[curOff + x - bpp] : 0, u = y > 0 ? pixels[prevOff + x] : 0;
            v = cur - ((l + u) >> 1);
          } else {
            var l = x >= bpp ? pixels[curOff + x - bpp] : 0, u = y > 0 ? pixels[prevOff + x] : 0;
            var ul = (y > 0 && x >= bpp) ? pixels[prevOff + x - bpp] : 0;
            v = cur - paeth(l, u, ul);
          }
          var b = v & 0xff;
          arr[x] = b;
          score += b > 127 ? 256 - b : b;
        }
        if (score < bestScore) { bestScore = score; bestType = t; }
      }
      out[pos++] = bestType;
      out.set(cand[bestType], pos);
      pos += stride;
    }
    return out;
  }

  function alphaMul(rgba) {
    var out = new Uint8Array(rgba.length);
    for (var i = 0; i < rgba.length; i += 4) {
      var aByte = rgba[i + 3];
      if (aByte === 255) { out[i] = rgba[i]; out[i+1] = rgba[i+1]; out[i+2] = rgba[i+2]; out[i+3] = 255; }
      else if (aByte !== 0) { var a = aByte * INV255; out[i] = (rgba[i]*a + 0.5) | 0; out[i+1] = (rgba[i+1]*a + 0.5) | 0; out[i+2] = (rgba[i+2]*a + 0.5) | 0; out[i+3] = aByte; }
    }
    return out;
  }

  function packStraightFromPre(pr, pg, pb, pa) {
    var a = clamp255(pa);
    if (a === 0) return 0;
    var ia = 255 / a;
    return ((a << 24) | (clamp255(pb * ia) << 16) | (clamp255(pg * ia) << 8) | clamp255(pr * ia)) >>> 0;
  }

  function qStats(nimg, i0, i1) {
    var r0=0, r1=0, r2=0, r3=0, r5=0, r6=0, r7=0, r10=0, r11=0, r15=0, m0=0, m1=0, m2=0, m3=0;
    for (var i = i0; i < i1; i += 4) {
      var r = nimg[i], g = nimg[i+1], b = nimg[i+2], a = nimg[i+3];
      m0 += r; m1 += g; m2 += b; m3 += a;
      r0 += r*r; r1 += r*g; r2 += r*b; r3 += r*a;
      r5 += g*g; r6 += g*b; r7 += g*a;
      r10 += b*b; r11 += b*a; r15 += a*a;
    }
    var s = INV255_SQ;
    return {
      R: [r0*s, r1*s, r2*s, r3*s, r1*s, r5*s, r6*s, r7*s, r2*s, r6*s, r10*s, r11*s, r3*s, r7*s, r11*s, r15*s],
      m: [m0*INV255, m1*INV255, m2*INV255, m3*INV255],
      N: (i1 - i0) >> 2
    };
  }

  function qEstats(st) {
    var R = st.R, m = st.m, N = st.N, m0 = m[0], m1 = m[1], m2 = m[2], m3 = m[3], iN = N === 0 ? 0 : 1 / N;
    var Rj = [
      R[0]-m0*m0*iN, R[1]-m0*m1*iN, R[2]-m0*m2*iN, R[3]-m0*m3*iN,
      R[4]-m1*m0*iN, R[5]-m1*m1*iN, R[6]-m1*m2*iN, R[7]-m1*m3*iN,
      R[8]-m2*m0*iN, R[9]-m2*m1*iN, R[10]-m2*m2*iN, R[11]-m2*m3*iN,
      R[12]-m3*m0*iN, R[13]-m3*m1*iN, R[14]-m3*m2*iN, R[15]-m3*m3*iN
    ];
    var b = [0.3, 0.5, 0.7, 0.2], mi = 0, tmi = 0;
    if (N !== 0) {
      for (var i = 0; i < 10; i++) {
        b = m4MultVec(Rj, b);
        tmi = Math.sqrt(m4Dot(b, b));
        if (tmi < 1e-12) { mi = 0; b = [0.3, 0.5, 0.7, 0.2]; break; }
        b = m4Sml(1 / tmi, b);
        if (Math.abs(tmi - mi) < 1e-9) { mi = tmi; break; }
        mi = tmi;
      }
    }
    var q = [m0*iN, m1*iN, m2*iN, m3*iN];
    return {
      Cov: Rj, q: q, e: b, L: mi, eMq255: m4Dot(m4Sml(255, q), b), eMq: m4Dot(b, q),
      rgba: packStraightFromPre(255*q[0], 255*q[1], 255*q[2], 255*q[3])
    };
  }

  function splitPixels(nimg, nimg32, i0, i1, e, eMq) {
    var start = i0, end = i1;
    i1 -= 4;
    while (i0 < i1) {
      while (i0 < i1 && vecDot(nimg, i0, e) <= eMq) i0 += 4;
      while (i0 < i1 && vecDot(nimg, i1, e) > eMq) i1 -= 4;
      if (i0 >= i1) break;
      var t = nimg32[i0 >> 2]; nimg32[i0 >> 2] = nimg32[i1 >> 2]; nimg32[i1 >> 2] = t;
      i0 += 4; i1 -= 4;
    }
    while (i0 < end && vecDot(nimg, i0, e) <= eMq) i0 += 4;
    while (i0 > start && vecDot(nimg, i0 - 4, e) > eMq) i0 -= 4;
    return i0;
  }

  function buildPrePalette(paletteList) {
    var palPre = new Uint8Array(paletteList.length * 4);
    for (var p = 0; p < paletteList.length; p++) {
      var c = paletteList[p] >>> 0, r = c & 255, g = (c >>> 8) & 255, b = (c >>> 16) & 255, a = (c >>> 24) & 255, off = p << 2;
      if (a === 255) { palPre[off] = r; palPre[off+1] = g; palPre[off+2] = b; palPre[off+3] = 255; }
      else if (a !== 0) { var fa = a * INV255; palPre[off] = (r*fa + 0.5) | 0; palPre[off+1] = (g*fa + 0.5) | 0; palPre[off+2] = (b*fa + 0.5) | 0; palPre[off+3] = a; }
    }
    return palPre;
  }

  function distSqPre(r, g, b, a, palPre, idx) {
    var o = idx << 2, dr = r - palPre[o], dg = g - palPre[o+1], db = b - palPre[o+2], da = a - palPre[o+3];
    return dr*dr + dg*dg + db*db + 2*da*da;
  }

  function findNearest(r, g, b, a, palPre, palLen, hintIdx) {
    var bestIdx = (hintIdx >= 0 && hintIdx < palLen) ? hintIdx : 0;
    var bestDist = distSqPre(r, g, b, a, palPre, bestIdx);
    if (bestDist === 0) return bestIdx;
    for (var p = 0; p < palLen; p++) {
      var o = p << 2, da = a - palPre[o+3], d = 2*da*da;
      if (d >= bestDist) continue;
      var dg = g - palPre[o+1]; d += dg*dg;
      if (d >= bestDist) continue;
      var dr = r - palPre[o]; d += dr*dr;
      if (d >= bestDist) continue;
      var db = b - palPre[o+2]; d += db*db;
      if (d < bestDist) { bestDist = d; bestIdx = p; if (bestDist === 0) break; }
    }
    return bestIdx;
  }

  function treeHint(root, r, g, b, a) {
    var nd = root;
    while (nd.left) { var e = nd.est.e; nd = (r*e[0] + g*e[1] + b*e[2] + a*e[3]) <= nd.est.eMq255 ? nd.left : nd.right; }
    return nd.idx;
  }

  function refinePalette(src, src32, n, root, paletteList) {
    var palLen = paletteList.length;
    if (palLen <= 1) return paletteList;
    var palPre = buildPrePalette(paletteList), cache = new Map();
    var sumR = new Float64Array(palLen), sumG = new Float64Array(palLen), sumB = new Float64Array(palLen), sumA = new Float64Array(palLen), cnt = new Uint32Array(palLen);
    var step = n > 120000 ? Math.floor(n / 120000) : 1;
    for (var i = 0; i < n; i += step) {
      var j = i << 2, key = src32[i], idx = cache.get(key);
      if (idx === undefined) {
        var r = src[j], g = src[j+1], b = src[j+2], a = src[j+3];
        idx = findNearest(r, g, b, a, palPre, palLen, treeHint(root, r, g, b, a));
        cache.set(key, idx);
      }
      sumR[idx] += src[j]; sumG[idx] += src[j+1]; sumB[idx] += src[j+2]; sumA[idx] += src[j+3]; cnt[idx]++;
    }
    var refined = [], seen = new Map();
    for (var p = 0; p < palLen; p++) {
      var c = paletteList[p] >>> 0;
      if (cnt[p] > 0) { var inv = 1 / cnt[p]; c = packStraightFromPre(sumR[p]*inv, sumG[p]*inv, sumB[p]*inv, sumA[p]*inv); }
      if (!seen.has(c)) { seen.set(c, refined.length); refined.push({ rgba: c, count: cnt[p] }); }
      else refined[seen.get(c)].count += cnt[p];
    }
    refined.sort(function (a, b) {
      var at = ((a.rgba >>> 24) & 255) < 255 ? 0 : 1, bt = ((b.rgba >>> 24) & 255) < 255 ? 0 : 1;
      return at !== bt ? at - bt : b.count - a.count;
    });
    return refined.map(function (x) { return x.rgba; });
  }

  function quantize(rgba, width, height, maxColors, ditherMode, ditherStrength) {
    var n = width * height;
    if (!n) return { indexed: new Uint8Array(0), palette: new Uint8Array(0), alpha: null, colors: 0 };
    var src = alphaMul(rgba), src32 = new Uint32Array(src.buffer);
    var nimg = new Uint8Array(src), nimg32 = new Uint32Array(nimg.buffer);
    var root = { i0: 0, i1: nimg.length, bst: qStats(nimg, 0, nimg.length), est: null, left: null, right: null, idx: 0 };
    root.est = qEstats(root.bst);
    var leafs = [root], ps = Math.max(2, Math.min(256, maxColors || 256));

    while (leafs.length < ps) {
      var maxL = 0, mi = -1;
      for (var i = 0; i < leafs.length; i++) if (leafs[i].est.L > maxL) { maxL = leafs[i].est.L; mi = i; }
      if (mi === -1 || maxL < 1e-3) break;
      var node = leafs[mi], s0 = splitPixels(nimg, nimg32, node.i0, node.i1, node.est.e, node.est.eMq255);
      if (s0 <= node.i0 || s0 >= node.i1) { node.est.L = 0; continue; }
      var ln = { i0: node.i0, i1: s0, bst: qStats(nimg, node.i0, s0), est: null, left: null, right: null, idx: 0 };
      ln.est = qEstats(ln.bst);
      var rn = { i0: s0, i1: node.i1, bst: { R: new Array(16), m: new Array(4), N: node.bst.N - ln.bst.N }, est: null, left: null, right: null, idx: 0 };
      for (var k = 0; k < 16; k++) rn.bst.R[k] = node.bst.R[k] - ln.bst.R[k];
      for (var k = 0; k < 4; k++) rn.bst.m[k] = node.bst.m[k] - ln.bst.m[k];
      rn.est = qEstats(rn.bst);
      node.left = ln; node.right = rn; leafs[mi] = ln; leafs.push(rn);
    }

    var paletteList = [], cmap = new Map();
    for (var p = 0; p < leafs.length; p++) {
      var c = leafs[p].est.rgba >>> 0, idx = cmap.get(c);
      if (idx === undefined) { idx = paletteList.length; cmap.set(c, idx); paletteList.push(c); }
      leafs[p].idx = idx;
    }

    paletteList = refinePalette(src, src32, n, root, paletteList);
    var palLen = paletteList.length, palPre = buildPrePalette(paletteList);
    for (var p = 0; p < leafs.length; p++) {
      var lc = leafs[p].est.rgba >>> 0, la = (lc >>> 24) & 255, lfa = la * INV255;
      leafs[p].idx = findNearest(((lc & 255)*lfa + 0.5) | 0, (((lc >>> 8) & 255)*lfa + 0.5) | 0, (((lc >>> 16) & 255)*lfa + 0.5) | 0, la, palPre, palLen, 0);
    }

    var indexed = new Uint8Array(n), exactCache = new Map();
    if (ditherMode === 'floyd' && palLen > 1 && ditherStrength > 0) {
      var errCur = new Float32Array((width + 2) * 4), errNxt = new Float32Array((width + 2) * 4);
      var k7 = (7/16)*ditherStrength, k3 = (3/16)*ditherStrength, k5 = (5/16)*ditherStrength, k1 = (1/16)*ditherStrength;
      for (var y = 0; y < height; y++) {
        errNxt.fill(0);
        for (var x = 0, rowOff = y * width; x < width; x++) {
          var i = rowOff + x, j = i << 2, eo = (x + 1) << 2;
          var cr = src[j] + errCur[eo], cg = src[j+1] + errCur[eo+1], cb = src[j+2] + errCur[eo+2], ca = src[j+3] + errCur[eo+3];
          cr = cr < 0 ? 0 : (cr > 255 ? 255 : cr); cg = cg < 0 ? 0 : (cg > 255 ? 255 : cg);
          cb = cb < 0 ? 0 : (cb > 255 ? 255 : cb); ca = ca < 0 ? 0 : (ca > 255 ? 255 : ca);
          var best = findNearest(cr, cg, cb, ca, palPre, palLen, treeHint(root, cr, cg, cb, ca));
          indexed[i] = best;
          var po = best << 2, er = cr - palPre[po], eg = cg - palPre[po+1], eb = cb - palPre[po+2], ea = ca - palPre[po+3];
          if (er*er + eg*eg + eb*eb + ea*ea <= 12) continue;
          er = clampErr(er); eg = clampErr(eg); eb = clampErr(eb); ea = clampErr(ea);
          var eR = (x + 2) << 2, eDL = x << 2;
          errCur[eR] += er*k7; errCur[eR+1] += eg*k7; errCur[eR+2] += eb*k7; errCur[eR+3] += ea*k7;
          errNxt[eDL] += er*k3; errNxt[eDL+1] += eg*k3; errNxt[eDL+2] += eb*k3; errNxt[eDL+3] += ea*k3;
          errNxt[eo] += er*k5; errNxt[eo+1] += eg*k5; errNxt[eo+2] += eb*k5; errNxt[eo+3] += ea*k5;
          errNxt[eR] += er*k1; errNxt[eR+1] += eg*k1; errNxt[eR+2] += eb*k1; errNxt[eR+3] += ea*k1;
        }
        var tmp = errCur; errCur = errNxt; errNxt = tmp;
      }
    } else if (ditherMode === 'bayer' && palLen > 1 && ditherStrength > 0) {
      var ditherCache = new Map();
      for (var y = 0; y < height; y++) {
        for (var x = 0, rowOff = y * width, by = (y & 3) << 2; x < width; x++) {
          var i = rowOff + x, j = i << 2, key = src32[i], baseIdx = exactCache.get(key);
          var r = src[j], g = src[j+1], b = src[j+2], a = src[j+3];
          if (baseIdx === undefined) { baseIdx = findNearest(r, g, b, a, palPre, palLen, treeHint(root, r, g, b, a)); exactCache.set(key, baseIdx); }
          var distSq = distSqPre(r, g, b, a, palPre, baseIdx);
          if (distSq <= 16) { indexed[i] = baseIdx; continue; }
          var bSlot = by | (x & 3), dKey = key * 16 + bSlot, dIdx = ditherCache.get(dKey);
          if (dIdx === undefined) {
            var delta = BAYER4[bSlot] * Math.min(24, Math.sqrt(distSq) * 1.15) * ditherStrength;
            var dr = r + delta, dg = g + delta, db = b + delta;
            dIdx = findNearest(dr < 0 ? 0 : (dr > 255 ? 255 : dr), dg < 0 ? 0 : (dg > 255 ? 255 : dg), db < 0 ? 0 : (db > 255 ? 255 : db), a, palPre, palLen, baseIdx);
            if (ditherCache.size < 131072) ditherCache.set(dKey, dIdx);
          }
          indexed[i] = dIdx;
        }
      }
    } else {
      for (var i = 0; i < n; i++) {
        var key = src32[i], best = exactCache.get(key);
        if (best === undefined) {
          var j = i << 2, r = src[j], g = src[j+1], b = src[j+2], a = src[j+3];
          best = findNearest(r, g, b, a, palPre, palLen, treeHint(root, r, g, b, a));
          exactCache.set(key, best);
        }
        indexed[i] = best;
      }
    }

    var lastTrans = -1, palette = new Uint8Array(palLen * 3);
    for (var p = 0; p < palLen; p++) {
      var c = paletteList[p] >>> 0;
      palette[p*3] = c & 255; palette[p*3+1] = (c >>> 8) & 255; palette[p*3+2] = (c >>> 16) & 255;
      if (((c >>> 24) & 255) < 255) lastTrans = p;
    }
    var alpha = lastTrans >= 0 ? new Uint8Array(lastTrans + 1) : null;
    if (alpha) for (var p = 0; p <= lastTrans; p++) alpha[p] = (paletteList[p] >>> 24) & 255;
    return { indexed: indexed, palette: palette, alpha: alpha, colors: palLen };
  }

  function packIndexedRaw(indexed, width, height, colors) {
    var bitDepth = colors <= 2 ? 1 : (colors <= 4 ? 2 : (colors <= 16 ? 4 : 8));
    var rowBytes = (width * bitDepth + 7) >> 3, out = new Uint8Array((rowBytes + 1) * height), pos = 0;
    if (bitDepth === 8) {
      for (var y = 0; y < height; y++) { out[pos++] = 0; out.set(indexed.subarray(y * width, (y + 1) * width), pos); pos += width; }
    } else {
      var ppb = 8 / bitDepth, mask = (1 << bitDepth) - 1;
      for (var y = 0; y < height; y++) {
        out[pos++] = 0;
        for (var x = 0, rowOff = y * width; x < width; x += ppb) {
          var v = 0, shift = 8 - bitDepth, lim = Math.min(ppb, width - x);
          for (var b = 0; b < lim; b++, shift -= bitDepth) v |= (indexed[rowOff + x + b] & mask) << shift;
          out[pos++] = v;
        }
      }
    }
    return { raw: out, bitDepth: bitDepth };
  }

  function decodeToRgba(bitmap, width, height) {
    var canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(width, height) : global.document.createElement('canvas');
    if (typeof OffscreenCanvas !== 'function') { canvas.width = width; canvas.height = height; }
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (width !== bitmap.width || height !== bitmap.height) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, width, height);
    } else {
      ctx.drawImage(bitmap, 0, 0);
    }
    var rgba = ctx.getImageData(0, 0, width, height).data;
    canvas.width = 0; canvas.height = 0;
    return rgba;
  }

  async function encode(bytes, opts) {
    if (typeof CompressionStream !== 'function' || typeof createImageBitmap !== 'function') return bytes;
    var bitmap = null;
    try {
      bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      var srcW = bitmap.width, srcH = bitmap.height;
      if (!srcW || !srcH) return bytes;
      var dim = resolveSize(srcW, srcH, opts), width = dim.width, height = dim.height, resized = dim.resized;
      var rgba = decodeToRgba(bitmap, width, height);
      if (bitmap.close) { bitmap.close(); bitmap = null; }

      var mode = (opts && opts.mode === 'truecolor') ? 'truecolor' : 'indexed';
      var ditherOpt = opts && opts.dither !== undefined ? opts.dither : 'bayer';
      var ditherMode = (ditherOpt === false || ditherOpt === 'none') ? 'none' : (ditherOpt === 'floyd' ? 'floyd' : 'bayer');
      var ditherStrength = (opts && typeof opts.ditherStrength === 'number') ? Math.max(0, Math.min(1, opts.ditherStrength)) : 0.65;

      var ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
      dv.setUint32(0, width); dv.setUint32(4, height);
      var parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], raw, detailInfo;

      if (mode === 'truecolor') {
        var bitsCfg = resolveChannelBits(opts && opts.channelBits);
        var tc = quantizeTruecolor(rgba, width, height, bitsCfg, ditherMode, ditherStrength);
        raw = filterTruecolorRaw(tc.pixels, width, height, tc.bpp);
        ihdr[8] = 8; ihdr[9] = tc.colorType;
        parts.push(pngChunk('IHDR', ihdr));
        detailInfo = '真彩 ' + (tc.colorType === 6 ? 'RGBA' : 'RGB') + '(' + bitsCfg.label + ')';
      } else {
        var maxColors = Math.max(2, Math.min(256, (opts && opts.maxColors) || 256));
        var q = quantize(rgba, width, height, maxColors, ditherMode, ditherStrength);
        if (!q.colors) return bytes;
        var packedRaw = packIndexedRaw(q.indexed, width, height, q.colors);
        raw = packedRaw.raw;
        ihdr[8] = packedRaw.bitDepth; ihdr[9] = 3;
        parts.push(pngChunk('IHDR', ihdr), pngChunk('PLTE', q.palette));
        if (q.alpha) parts.push(pngChunk('tRNS', q.alpha));
        detailInfo = '索引 ' + q.colors + '色/' + packedRaw.bitDepth + '-bit';
      }

      var packed = await deflate(raw);
      if (!packed) return bytes;
      parts.push(pngChunk('IDAT', packed), pngChunk('IEND', new Uint8Array(0)));

      var total = 0;
      for (var i = 0; i < parts.length; i++) total += parts[i].length;
      var result = new Uint8Array(total), offset = 0;
      for (var i = 0; i < parts.length; i++) { result.set(parts[i], offset); offset += parts[i].length; }

      if (!resized && result.length >= bytes.length) return bytes;
      if (opts && opts.debug) {
        var sizeInfo = resized ? ('，尺寸 ' + srcW + 'x' + srcH + ' -> ' + width + 'x' + height) : '';
        console.info('[htmlToPdf] PNG 压缩：' + bytes.length + ' -> ' + result.length + ' bytes' + sizeInfo + '，' + detailInfo + '，抖动 ' + ditherMode);
      }
      return result;
    } catch (error) {
      if (opts && opts.debug) console.warn('[htmlToPdf] PNG 压缩失败，已使用原 PNG：', error);
      return bytes;
    } finally {
      if (bitmap && bitmap.close) bitmap.close();
    }
  }

  global.pngCompress = { version: '1.4.0', encode: encode };
})(typeof window !== 'undefined' ? window : globalThis);
