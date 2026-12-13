export type MqttPacket =
  | {
      type: 'connack';
      reasonCode: number;
      serverReference?: string;
      userProperties: Record<string, string>;
    }
  | {
      type: 'suback';
      packetId: number;
      reasonCodes: number[];
      userProperties: Record<string, string>;
    }
  | {
      type: 'publish';
      topic: string;
      qos: number;
      packetId?: number;
      userProperties: Record<string, string>;
      payload: Buffer;
    }
  | { type: 'pingresp' }
  | { type: 'disconnect'; reasonCode: number }
  | { type: 'unknown'; packetType: number };

function encodeString(str: string): Buffer {
  const bytes = Buffer.from(str, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(bytes.length, 0);
  return Buffer.concat([len, bytes]);
}

function encodeVarInt(num: number): Buffer {
  const out: number[] = [];
  let n = num;
  do {
    let byte = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) byte |= 0x80;
    out.push(byte);
  } while (n > 0);
  return Buffer.from(out);
}

function encodeUserProperties(props: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(props)) {
    parts.push(Buffer.from([0x26]), encodeString(k), encodeString(v));
  }
  return Buffer.concat(parts);
}

function readVarInt(buf: Buffer, offset: number): { value: number; nextOffset: number } {
  let multiplier = 1;
  let value = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++]!;
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      return { value, nextOffset: pos };
    }
    multiplier *= 128;
  }
  throw new Error('Malformed MQTT variable integer');
}

function readUtf8String(buf: Buffer, offset: number): { value: string; nextOffset: number } {
  if (offset + 2 > buf.length) throw new Error('Malformed MQTT UTF-8 string length');
  const len = buf.readUInt16BE(offset);
  const start = offset + 2;
  const end = start + len;
  if (end > buf.length) throw new Error('Malformed MQTT UTF-8 string body');
  return { value: buf.subarray(start, end).toString('utf8'), nextOffset: end };
}

function readBinary(buf: Buffer, offset: number): { value: Buffer; nextOffset: number } {
  if (offset + 2 > buf.length) throw new Error('Malformed MQTT binary length');
  const len = buf.readUInt16BE(offset);
  const start = offset + 2;
  const end = start + len;
  if (end > buf.length) throw new Error('Malformed MQTT binary body');
  return { value: buf.subarray(start, end), nextOffset: end };
}

function parseProperties(
  buf: Buffer,
  offset: number
): {
  serverReference?: string;
  userProperties: Record<string, string>;
  nextOffset: number;
} {
  const propLen = readVarInt(buf, offset);
  let pos = propLen.nextOffset;
  const end = Math.min(buf.length, pos + propLen.value);
  const userProperties: Record<string, string> = {};
  let serverReference: string | undefined;

  while (pos < end) {
    const propId = buf[pos++]!;
    switch (propId) {
      case 0x01: // Payload Format Indicator (byte)
      case 0x17: // Request Problem Information (byte)
      case 0x19: // Request Response Information (byte)
      case 0x24: // Maximum QoS (byte)
      case 0x25: // Retain Available (byte)
      case 0x28: // Wildcard Subscription Available (byte)
      case 0x29: // Subscription Identifiers Available (byte)
      case 0x2a: // Shared Subscription Available (byte)
        pos += 1;
        break;
      case 0x13: // Server Keep Alive (int16)
      case 0x21: // Receive Maximum (int16)
      case 0x23: // Topic Alias (int16)
      case 0x22: // Topic Alias Maximum (int16)
        pos += 2;
        break;
      case 0x02: // Message Expiry Interval (int32)
      case 0x11: // Session Expiry Interval (int32)
      case 0x18: // Will Delay Interval (int32)
      case 0x27: // Maximum Packet Size (int32)
        pos += 4;
        break;
      case 0x0b: { // Subscription Identifier (varint)
        pos = readVarInt(buf, pos).nextOffset;
        break;
      }
      case 0x1c: { // Server Reference (utf8)
        const s = readUtf8String(buf, pos);
        serverReference = s.value;
        pos = s.nextOffset;
        break;
      }
      case 0x26: { // User Property (utf8 key + utf8 value)
        const k = readUtf8String(buf, pos);
        const v = readUtf8String(buf, k.nextOffset);
        userProperties[k.value] = v.value;
        pos = v.nextOffset;
        break;
      }
      case 0x03: // Content Type
      case 0x08: // Response Topic
      case 0x12: // Assigned Client Identifier
      case 0x15: // Authentication Method
      case 0x1a: // Response Information
      case 0x1f: { // Reason String
        pos = readUtf8String(buf, pos).nextOffset;
        break;
      }
      case 0x09: // Correlation Data
      case 0x16: { // Authentication Data
        pos = readBinary(buf, pos).nextOffset;
        break;
      }
      default:
        // Stop parsing unknown properties safely at end
        pos = end;
        break;
    }
  }

  return { serverReference, userProperties, nextOffset: end };
}

export function encodeMqttConnect(opts: {
  clientId?: string;
  keepAlive?: number;
  authMethod: string;
  userProperties: Record<string, string>;
}): Buffer {
  const props = Buffer.concat([
    Buffer.from([0x15]),
    encodeString(opts.authMethod),
    encodeUserProperties(opts.userProperties),
  ]);
  const keepAlive = opts.keepAlive ?? 45;
  const variableHeader = Buffer.concat([
    encodeString('MQTT'),
    Buffer.from([0x05, 0x02, (keepAlive >> 8) & 0xff, keepAlive & 0xff]),
    encodeVarInt(props.length),
    props,
  ]);
  const payload = encodeString(opts.clientId ?? '');
  const body = Buffer.concat([variableHeader, payload]);
  return Buffer.concat([Buffer.from([0x10]), encodeVarInt(body.length), body]);
}

export function encodeMqttSubscribe(
  packetId: number,
  topic: string,
  userProperties: Record<string, string>
): Buffer {
  const props = encodeUserProperties(userProperties);
  const variableHeader = Buffer.concat([
    Buffer.from([(packetId >> 8) & 0xff, packetId & 0xff]),
    encodeVarInt(props.length),
    props,
  ]);
  const payload = Buffer.concat([encodeString(topic), Buffer.from([0x00])]);
  const body = Buffer.concat([variableHeader, payload]);
  return Buffer.concat([Buffer.from([0x82]), encodeVarInt(body.length), body]);
}

export function encodeMqttPubAck(packetId: number): Buffer {
  return Buffer.from([0x40, 0x02, (packetId >> 8) & 0xff, packetId & 0xff]);
}

export function encodeMqttPingReq(): Buffer {
  return Buffer.from([0xc0, 0x00]);
}

export function parseMqttPacket(buf: Buffer): MqttPacket {
  if (buf.length < 2) {
    throw new Error('MQTT packet too short');
  }
  const packetType = buf[0]! & 0xf0;
  const flags = buf[0]! & 0x0f;
  const rem = readVarInt(buf, 1);
  const bodyStart = rem.nextOffset;
  const packetEnd = Math.min(buf.length, bodyStart + rem.value);

  if (packetType === 0x20) {
    const reasonCode = buf[bodyStart + 1] ?? 0;
    const props =
      bodyStart + 2 < packetEnd
        ? parseProperties(buf, bodyStart + 2)
        : { userProperties: {} as Record<string, string>, nextOffset: packetEnd };
    return {
      type: 'connack',
      reasonCode,
      ...(props.serverReference ? { serverReference: props.serverReference } : {}),
      userProperties: props.userProperties,
    };
  }

  if (packetType === 0x90) {
    const packetId = buf.readUInt16BE(bodyStart);
    const props = parseProperties(buf, bodyStart + 2);
    const reasonCodes: number[] = [];
    for (let i = props.nextOffset; i < packetEnd; i++) {
      reasonCodes.push(buf[i]!);
    }
    return {
      type: 'suback',
      packetId,
      reasonCodes,
      userProperties: props.userProperties,
    };
  }

  if (packetType === 0x30) {
    const qos = (flags >> 1) & 0x03;
    const topicRes = readUtf8String(buf, bodyStart);
    let pos = topicRes.nextOffset;
    let packetId: number | undefined;
    if (qos > 0) {
      packetId = buf.readUInt16BE(pos);
      pos += 2;
    }
    const props = parseProperties(buf, pos);
    const payload = buf.subarray(props.nextOffset, packetEnd);
    return {
      type: 'publish',
      topic: topicRes.value,
      qos,
      ...(packetId !== undefined ? { packetId } : {}),
      userProperties: props.userProperties,
      payload,
    };
  }

  if (packetType === 0xd0) {
    return { type: 'pingresp' };
  }

  if (packetType === 0xe0) {
    return { type: 'disconnect', reasonCode: buf[bodyStart] ?? 0 };
  }

  return { type: 'unknown', packetType };
}
