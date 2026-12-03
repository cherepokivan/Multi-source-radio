import { randomInt } from "node:crypto";

const OGG_FIXED_HEADER_SIZE = 27;
const MAX_PAGE_SEGMENTS = 255;
const OGG_CRC_POLYNOMIAL = 0x04c11db7;

export interface OggOpusMuxerOptions {
  channels: 1 | 2;
  inputSampleRate?: number;
  preSkipSamples: number;
  serialNumber?: number;
  vendor?: string;
}

/** Minimal live Ogg Opus muxer: one Opus packet per page, suitable for realtime output. */
export class OggOpusMuxer {
  readonly serialNumber: number;
  private readonly channels: 1 | 2;
  private readonly inputSampleRate: number;
  private readonly preSkipSamples: number;
  private readonly vendor: string;
  private pageSequence = 0;
  private encodedSamples = 0;
  private headersEmitted = false;

  constructor(options: OggOpusMuxerOptions) {
    const inputSampleRate = options.inputSampleRate ?? 48_000;
    const serialNumber = options.serialNumber ?? randomInt(1, 0x1_0000_0000);
    if (options.channels !== 1 && options.channels !== 2) {
      throw new RangeError("Ogg Opus supports one or two channels in this muxer");
    }
    if (!Number.isInteger(inputSampleRate) || inputSampleRate <= 0 || inputSampleRate > 0xffff_ffff) {
      throw new RangeError("inputSampleRate must be a positive 32-bit integer");
    }
    if (!Number.isInteger(options.preSkipSamples) || options.preSkipSamples < 0 || options.preSkipSamples > 0xffff) {
      throw new RangeError("preSkipSamples must fit the unsigned 16-bit OpusHead field");
    }
    if (!Number.isInteger(serialNumber) || serialNumber < 0 || serialNumber > 0xffff_ffff) {
      throw new RangeError("serialNumber must fit the unsigned 32-bit Ogg field");
    }
    this.channels = options.channels;
    this.inputSampleRate = inputSampleRate;
    this.preSkipSamples = options.preSkipSamples;
    this.serialNumber = serialNumber;
    this.vendor = options.vendor ?? "Multi-source-radio";
  }

  /** Emit the mandatory identification and comment packets at the start of a logical stream. */
  initialPages(): Buffer[] {
    if (this.headersEmitted) {
      throw new Error("Ogg Opus headers have already been emitted");
    }
    this.headersEmitted = true;
    return [
      this.createPage(makeOpusHead(this.channels, this.inputSampleRate, this.preSkipSamples), 0n, 0x02),
      this.createPage(makeOpusTags(this.vendor), 0n, 0x00),
    ];
  }

  /** Wrap one raw Opus packet in an Ogg page and advance the 48 kHz granule position. */
  audioPage(packet: Uint8Array, samplesPerChannel: number): Buffer {
    if (!this.headersEmitted) {
      throw new Error("Ogg Opus headers must be emitted before audio packets");
    }
    if (packet.byteLength === 0) {
      throw new RangeError("Opus packet must not be empty");
    }
    if (!Number.isInteger(samplesPerChannel) || samplesPerChannel <= 0) {
      throw new RangeError("samplesPerChannel must be a positive integer");
    }
    this.encodedSamples += samplesPerChannel;
    const granulePosition = BigInt(this.preSkipSamples + this.encodedSamples);
    return this.createPage(Buffer.from(packet), granulePosition, 0x00);
  }

  private createPage(packet: Buffer, granulePosition: bigint, headerType: number): Buffer {
    const lacing = makeLacing(packet.byteLength);
    if (lacing.length > MAX_PAGE_SEGMENTS) {
      throw new RangeError("Ogg packet is too large to fit in a single page");
    }
    const page = Buffer.alloc(OGG_FIXED_HEADER_SIZE + lacing.length + packet.byteLength);
    page.write("OggS", 0, "ascii");
    page[4] = 0;
    page[5] = headerType;
    page.writeBigInt64LE(granulePosition, 6);
    page.writeUInt32LE(this.serialNumber, 14);
    page.writeUInt32LE(this.pageSequence, 18);
    page.writeUInt32LE(0, 22);
    page[26] = lacing.length;
    for (let index = 0; index < lacing.length; index += 1) {
      page[OGG_FIXED_HEADER_SIZE + index] = lacing[index]!;
    }
    packet.copy(page, OGG_FIXED_HEADER_SIZE + lacing.length);
    page.writeUInt32LE(oggCrc(page), 22);
    this.pageSequence = (this.pageSequence + 1) >>> 0;
    return page;
  }
}

function makeOpusHead(channels: 1 | 2, inputSampleRate: number, preSkipSamples: number): Buffer {
  const packet = Buffer.alloc(19);
  packet.write("OpusHead", 0, "ascii");
  packet[8] = 1;
  packet[9] = channels;
  packet.writeUInt16LE(preSkipSamples, 10);
  packet.writeUInt32LE(inputSampleRate, 12);
  packet.writeInt16LE(0, 16);
  packet[18] = 0;
  return packet;
}

function makeOpusTags(vendor: string): Buffer {
  const vendorBytes = Buffer.from(vendor, "utf8");
  const packet = Buffer.alloc(8 + 4 + vendorBytes.byteLength + 4);
  packet.write("OpusTags", 0, "ascii");
  packet.writeUInt32LE(vendorBytes.byteLength, 8);
  vendorBytes.copy(packet, 12);
  packet.writeUInt32LE(0, 12 + vendorBytes.byteLength);
  return packet;
}

function makeLacing(packetLength: number): number[] {
  const lacing: number[] = [];
  let remaining = packetLength;
  while (remaining >= 255) {
    lacing.push(255);
    remaining -= 255;
  }
  lacing.push(remaining);
  return lacing;
}

function oggCrc(page: Buffer): number {
  let crc = 0;
  for (let index = 0; index < page.byteLength; index += 1) {
    const byte = index >= 22 && index < 26 ? 0 : page[index]!;
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]!) >>> 0;
  }
  return crc;
}

const CRC_TABLE = createCrcTable();

function createCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index += 1) {
    let value = index << 24;
    for (let bit = 0; bit < 8; bit += 1) {
      value = ((value << 1) ^ ((value & 0x8000_0000) === 0 ? 0 : OGG_CRC_POLYNOMIAL)) >>> 0;
    }
    table[index] = value;
  }
  return table;
}
