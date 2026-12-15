// Codificador/decodificador bencode (BEP 3) — strings como Buffer, dicionários sem protótipo.

export function decode(buf, start = 0) {
  let i = start;

  function parseValue() {
    if (i >= buf.length) throw new Error('bencode: fim inesperado');
    const c = buf[i];

    // inteiro: i<num>e
    if (c === 0x69) {
      const end = buf.indexOf(0x65, i + 1);
      if (end < 0) throw new Error('bencode: inteiro sem terminador');
      const raw = buf.toString('latin1', i + 1, end);
      i = end + 1;
      if (!/^-?\d+$/.test(raw)) throw new Error('bencode: inteiro inválido');
      const num = Number(raw);
      return Number.isSafeInteger(num) ? num : BigInt(raw);
    }

    // string: <len>:<bytes>
    if (c >= 0x30 && c <= 0x39) {
      const colon = buf.indexOf(0x3a, i);
      if (colon < 0) throw new Error('bencode: string sem ":"');
      const len = Number(buf.toString('latin1', i, colon));
      if (!Number.isSafeInteger(len) || len < 0) throw new Error('bencode: tamanho inválido');
      const from = colon + 1;
      if (from + len > buf.length) throw new Error('bencode: string truncada');
      const out = buf.subarray(from, from + len);
      i = from + len;
      return out;
    }

    // lista: l<valores>e
    if (c === 0x6c) {
      i++;
      const arr = [];
      while (buf[i] !== 0x65) {
        if (i >= buf.length) throw new Error('bencode: lista truncada');
        arr.push(parseValue());
      }
      i++;
      return arr;
    }

    // dicionário: d<chave><valor>e (chaves ordenadas)
    if (c === 0x64) {
      i++;
      const obj = Object.create(null);
      while (buf[i] !== 0x65) {
        if (i >= buf.length) throw new Error('bencode: dicionário truncado');
        const keyBuf = parseValue();
        if (!Buffer.isBuffer(keyBuf)) throw new Error('bencode: chave não é string');
        obj[keyBuf.toString('utf8')] = parseValue();
      }
      i++;
      return obj;
    }

    throw new Error(`bencode: byte inesperado 0x${c.toString(16)} em ${i}`);
  }

  const value = parseValue();
  return { value, end: i };
}

export function encode(value) {
  if (Buffer.isBuffer(value)) {
    return Buffer.concat([Buffer.from(`${value.length}:`, 'latin1'), value]);
  }
  if (typeof value === 'string') {
    return encode(Buffer.from(value, 'utf8'));
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('bencode: número inválido');
    if (typeof value === 'number' && !Number.isInteger(value)) value = Math.trunc(value);
    return Buffer.from(`i${value.toString()}e`, 'latin1');
  }
  if (Array.isArray(value)) {
    const parts = [Buffer.from('l', 'latin1')];
    for (const v of value) parts.push(encode(v));
    parts.push(Buffer.from('e', 'latin1'));
    return Buffer.concat(parts);
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    const parts = [Buffer.from('d', 'latin1')];
    for (const k of keys) {
      if (value[k] === undefined || value[k] === null) continue;
      parts.push(encode(k), encode(value[k]));
    }
    parts.push(Buffer.from('e', 'latin1'));
    return Buffer.concat(parts);
  }
  throw new Error(`bencode: tipo não suportado (${typeof value})`);
}

export function tryDecode(buf) {
  try {
    return decode(buf).value;
  } catch {
    return null;
  }
}
