/* Minimal, dependency-free offline QR Code SVG generator (Byte mode, ECC L, versions 1-6) */
(function (global) {
  'use strict';

  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return EXP[LOG[a] + LOG[b]];
  }

  function rsGenerator(ecLen) {
    let g = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(g.length + 1).fill(0);
      const factor = EXP[i];
      for (let j = 0; j < g.length; j++) {
        next[j] ^= g[j];
        next[j + 1] ^= gfMul(g[j], factor);
      }
      g = next;
    }
    return g;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGenerator(ecLen);
    const res = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ res[0];
      res.copyWithin(0, 1);
      res[ecLen - 1] = 0;
      for (let j = 0; j < ecLen; j++) {
        res[j] ^= gfMul(gen[j + 1], factor);
      }
    }
    return Array.from(res);
  }

  // [version, size, totalDataBytes, ecBytesPerBlock, numBlocks, alignCoords]
  const VERSIONS = [
    null,
    { v: 1, size: 21, data: 19, ec: 7, blocks: 1, align: [] },
    { v: 2, size: 25, data: 34, ec: 10, blocks: 1, align: [6, 18] },
    { v: 3, size: 29, data: 55, ec: 15, blocks: 1, align: [6, 22] },
    { v: 4, size: 33, data: 80, ec: 20, blocks: 1, align: [6, 26] },
    { v: 5, size: 37, data: 108, ec: 26, blocks: 1, align: [6, 30] },
    { v: 6, size: 41, data: 136, ec: 18, blocks: 2, align: [6, 34] }
  ];

  // Format info for ECC L (01) + masks 0..7 (precomputed BCH + XOR 0x5412)
  const FORMAT_INFO_L = [
    0x77c4, 0x72f3, 0x7daa, 0x789d,
    0x662f, 0x6318, 0x6c41, 0x6976
  ];

  function encodeData(bytes, info) {
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    pushBits(0b0100, 4); // Byte mode
    pushBits(bytes.length, 8);
    for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
    const totalBits = info.data * 8;
    const term = Math.min(4, totalBits - bits.length);
    pushBits(0, term);
    while (bits.length % 8 !== 0) bits.push(0);

    const codewords = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      codewords.push(b);
    }
    const pads = [0xec, 0x11];
    let p = 0;
    while (codewords.length < info.data) {
      codewords.push(pads[p++ & 1]);
    }

    if (info.blocks === 1) {
      return codewords.concat(rsEncode(codewords, info.ec));
    }
    // Split evenly for v6 (2 blocks of 68 data bytes each)
    const bLen = info.data / info.blocks;
    const dataBlocks = [];
    const ecBlocks = [];
    for (let b = 0; b < info.blocks; b++) {
      const slice = codewords.slice(b * bLen, (b + 1) * bLen);
      dataBlocks.push(slice);
      ecBlocks.push(rsEncode(slice, info.ec));
    }
    const out = [];
    for (let i = 0; i < bLen; i++) {
      for (let b = 0; b < info.blocks; b++) out.push(dataBlocks[b][i]);
    }
    for (let i = 0; i < info.ec; i++) {
      for (let b = 0; b < info.blocks; b++) out.push(ecBlocks[b][i]);
    }
    return out;
  }

  function makeMatrix(info) {
    const n = info.size;
    const mat = Array.from({ length: n }, () => new Array(n).fill(null));
    const isFunc = Array.from({ length: n }, () => new Array(n).fill(false));

    const setFunc = (r, c, v) => {
      if (r >= 0 && r < n && c >= 0 && c < n) {
        mat[r][c] = v ? 1 : 0;
        isFunc[r][c] = true;
      }
    };

    const drawFinder = (r0, c0) => {
      for (let r = -1; r <= 7; r++) {
        for (let c = -1; c <= 7; c++) {
          const inside = r >= 0 && r <= 6 && c >= 0 && c <= 6;
          const dark = inside && (
            r === 0 || r === 6 || c === 0 || c === 6 ||
            (r >= 2 && r <= 4 && c >= 2 && c <= 4)
          );
          setFunc(r0 + r, c0 + c, dark);
        }
      }
    };

    drawFinder(0, 0);
    drawFinder(0, n - 7);
    drawFinder(n - 7, 0);

    // Alignment patterns
    const coords = info.align;
    for (let i = 0; i < coords.length; i++) {
      for (let j = 0; j < coords.length; j++) {
        const cr = coords[i], cc = coords[j];
        if (isFunc[cr][cc]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
            setFunc(cr + dr, cc + dc, dark);
          }
        }
      }
    }

    // Timing patterns
    for (let i = 8; i < n - 8; i++) {
      setFunc(6, i, i % 2 === 0);
      setFunc(i, 6, i % 2 === 0);
    }

    // Dark module
    setFunc(n - 8, 8, true);

    // Reserve format info cells
    for (let i = 0; i < 9; i++) {
      if (!isFunc[8][i]) { isFunc[8][i] = true; mat[8][i] = 0; }
      if (!isFunc[i][8]) { isFunc[i][8] = true; mat[i][8] = 0; }
    }
    for (let i = 0; i < 8; i++) {
      if (!isFunc[8][n - 1 - i]) { isFunc[8][n - 1 - i] = true; mat[8][n - 1 - i] = 0; }
      if (i < 7 && !isFunc[n - 1 - i][8]) { isFunc[n - 1 - i][8] = true; mat[n - 1 - i][8] = 0; }
    }

    return { mat, isFunc };
  }

  function applyFormat(mat, n, mask) {
    const bits = FORMAT_INFO_L[mask];
    const getBit = i => (bits >>> i) & 1;

    // Top-left & around
    for (let i = 0; i <= 5; i++) mat[8][i] = getBit(14 - i);
    mat[8][7] = getBit(8);
    mat[8][8] = getBit(7);
    mat[7][8] = getBit(6);
    for (let i = 0; i <= 5; i++) mat[5 - i][8] = getBit(5 - i);

    // Bottom-left & top-right
    for (let i = 0; i <= 6; i++) mat[n - 1 - i][8] = getBit(14 - i);
    for (let i = 0; i <= 7; i++) mat[8][n - 8 + i] = getBit(7 - i);
  }

  function placeDataAndMask(info, codewords, mask) {
    const { mat, isFunc } = makeMatrix(info);
    const n = info.size;
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    const maskFn = (r, c) => {
      switch (mask) {
        case 0: return (r + c) % 2 === 0;
        case 1: return r % 2 === 0;
        case 2: return c % 3 === 0;
        case 3: return (r + c) % 3 === 0;
        case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
        case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
        case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
        default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      }
    };

    let dir = -1;
    for (let col = n - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (let i = 0; i < n; i++) {
        const r = dir === -1 ? n - 1 - i : i;
        for (let dx = 0; dx < 2; dx++) {
          const c = col - dx;
          if (isFunc[r][c]) continue;
          let bit = 0;
          if (bitIdx < totalBits) {
            bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
            bitIdx++;
          }
          mat[r][c] = maskFn(r, c) ? (bit ^ 1) : bit;
        }
      }
      dir = -dir;
    }

    applyFormat(mat, n, mask);
    return mat;
  }

  function penaltyScore(mat) {
    const n = mat.length;
    let score = 0;
    for (let r = 0; r < n; r++) {
      let run = 1;
      for (let c = 1; c < n; c++) {
        if (mat[r][c] === mat[r][c - 1]) run++;
        else { if (run >= 5) score += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    for (let c = 0; c < n; c++) {
      let run = 1;
      for (let r = 1; r < n; r++) {
        if (mat[r][c] === mat[r - 1][c]) run++;
        else { if (run >= 5) score += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    for (let r = 0; r < n - 1; r++) {
      for (let c = 0; c < n - 1; c++) {
        const v = mat[r][c];
        if (v === mat[r][c + 1] && v === mat[r + 1][c] && v === mat[r + 1][c + 1]) score += 3;
      }
    }
    return score;
  }

  function generateQrSvg(text, pixelSize = 200) {
    const bytes = new TextEncoder().encode(String(text || ''));
    let info = null;
    for (let v = 1; v < VERSIONS.length; v++) {
      if (bytes.length + 2 <= VERSIONS[v].data) { info = VERSIONS[v]; break; }
    }
    if (!info) return '<p style="font-size:12px;">Tekst za długi dla kodu QR</p>';

    const codewords = encodeData(bytes, info);
    let bestMat = null;
    let bestScore = Infinity;
    for (let m = 0; m < 8; m++) {
      const mat = placeDataAndMask(info, codewords, m);
      const sc = penaltyScore(mat);
      if (sc < bestScore) { bestScore = sc; bestMat = mat; }
    }

    const n = info.size;
    const margin = 4;
    const total = n + margin * 2;
    let paths = '';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (bestMat[r][c]) {
          paths += `<rect x="${c + margin}" y="${r + margin}" width="1" height="1"/>`;
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${pixelSize}" height="${pixelSize}" shape-rendering="crispEdges" style="border-radius:12px;background:#ffffff;"><rect width="${total}" height="${total}" fill="#ffffff"/><g fill="#0f172a">${paths}</g></svg>`;
  }

  global.generateQrSvg = generateQrSvg;
})(window);
