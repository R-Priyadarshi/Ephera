/**
 * EPHERA — What a file really is (Stage 38)
 *
 * A received file is called out when its name or its first bytes show a program dressed up
 * as something else, and never for an honest name. Only real photos count as photos.
 */

import { checkReceivedFile, mediaType, plainFileName, photoType, showableText, HEAD_BYTES } from '../file-check.js';

function eq(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`FAIL: ${message} (got ${a}, expected ${e})`);
}

const bytes = (...parts) => {
  const list = parts.flatMap((p) => (typeof p === 'string' ? Array.from(p, (c) => c.charCodeAt(0)) : p));
  return Uint8Array.from(list);
};

// A Windows program's start: "MZ", and at byte 60 where its "PE" header is.
function windowsProgram(at = 0x80) {
  const head = new Uint8Array(HEAD_BYTES);
  head.set(bytes('MZ'));
  new DataView(head.buffer).setUint32(60, at, true);
  head.set(bytes('PE', [0, 0]), at);
  return head;
}

function testNames() {
  eq(checkReceivedFile('holiday.jpg'), null, 'an honest photo');
  eq(checkReceivedFile('setup.exe'), null, 'an honest program is not called out');
  eq(checkReceivedFile('archive.tar.gz'), null, 'two endings that are both honest');
  eq(checkReceivedFile('notes'), null, 'no ending at all');
  eq(checkReceivedFile('invoice.pdf.exe'), { name: 'invoice.pdf.exe', real: 'a Windows program', looks: 'a PDF' }, 'a program behind a PDF ending');
  eq(checkReceivedFile('Photo.JPG.scr'), { name: 'Photo.JPG.scr', real: 'a Windows program', looks: 'a photo' }, 'endings in capitals');
  eq(checkReceivedFile('report.docx.js'), { name: 'report.docx.js', real: 'a Windows script', looks: 'a Word file' }, 'a script behind a Word ending');
  eq(checkReceivedFile('invoice.pdf          .exe'), { name: 'invoice.pdf          .exe', real: 'a Windows program', looks: 'a PDF' }, 'spaces pushing the ending out of sight');
  eq(checkReceivedFile('song.mp3.apk'), { name: 'song.mp3.apk', real: 'an Android app', looks: 'a sound file' }, 'an Android app');
  eq(checkReceivedFile('app.js'), null, 'a script with an honest name');
}

function testTurnedNames() {
  // Reads "invoiceexe.pdf" where the turning character works.
  const turned = 'invoice\u202Efdp.exe';
  eq(plainFileName(turned), 'invoicefdp.exe', 'the name as it really reads');
  eq(checkReceivedFile(turned), { name: 'invoicefdp.exe', real: 'a Windows program', looks: '' }, 'a turned name that hides a program');
  eq(checkReceivedFile('photo\u2067gpj.txt\u2069'), { name: 'photogpj.txt', real: '', looks: '' }, 'a turned name is called out whatever it hides');
  eq(plainFileName('plain.txt'), 'plain.txt', 'a plain name is left alone');
  eq(plainFileName(null), '', 'not a name');
}

function testFirstBytes() {
  eq(checkReceivedFile('invoice.pdf', windowsProgram()), { name: 'invoice.pdf', real: 'a Windows program', looks: 'a PDF' }, 'a program named as a PDF');
  eq(checkReceivedFile('setup.exe', windowsProgram()), null, 'a program named as one');
  eq(checkReceivedFile('data.bin', windowsProgram()), null, 'an ending that claims nothing');
  // Text that starts with MZ is still text without the header.
  const text = new Uint8Array(HEAD_BYTES).fill(0x20);
  text.set(bytes('MZ, Mizoram, 2026'));
  eq(checkReceivedFile('regions.csv', text), null, 'text starting with MZ');
  const far = windowsProgram();
  new DataView(far.buffer).setUint32(60, HEAD_BYTES + 200, true);
  eq(checkReceivedFile('regions.csv', far), null, 'a header beyond the first bytes is not guessed at');
  eq(checkReceivedFile('clip.mp4', bytes([0x7f], 'ELF', [2, 1, 1])), { name: 'clip.mp4', real: 'a Linux program', looks: 'a video' }, 'a Linux program as a video');
  eq(checkReceivedFile('scan.png', bytes([0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1])), { name: 'scan.png', real: 'a Mac program', looks: 'a photo' }, 'a Mac program as a photo');
  eq(checkReceivedFile('memo.txt', bytes('#!/bin/sh\nrm -rf ~\n')), { name: 'memo.txt', real: 'a script', looks: 'a document' }, 'a script as a text file');
  eq(checkReceivedFile('memo.txt', bytes('#! not a script')), null, 'a line that only starts like one');
  eq(checkReceivedFile('cv.docx', bytes([0x4c, 0, 0, 0, 1, 0x14, 2, 0, 0, 0, 0, 0, 0xc0])), { name: 'cv.docx', real: 'a Windows shortcut', looks: 'a Word file' }, 'a shortcut as a Word file');
  eq(checkReceivedFile('photo.jpg', bytes([0xff, 0xd8, 0xff, 0xe0])), null, 'a photo that is one');
  eq(checkReceivedFile('invoice.pdf', new Uint8Array(0)), null, 'an empty file');
}

function testPhotos() {
  eq(photoType(bytes([0xff, 0xd8, 0xff, 0xe1])), 'image/jpeg', 'JPEG');
  eq(photoType(bytes([0x89], 'PNG', [0x0d, 0x0a, 0x1a, 0x0a])), 'image/png', 'PNG');
  eq(photoType(bytes('GIF89a')), 'image/gif', 'GIF');
  eq(photoType(bytes('GIF87a')), 'image/gif', 'old GIF');
  eq(photoType(bytes('RIFF', [0, 0, 0, 0], 'WEBP')), 'image/webp', 'WebP');
  eq(photoType(bytes('RIFF', [0, 0, 0, 0], 'WAVE')), '', 'a sound file in the same wrapping');
  eq(photoType(bytes('%PDF-1.7')), '', 'a PDF');
  eq(photoType(bytes([0xff, 0xd8])), '', 'too short to tell');
  eq(photoType(null), '', 'nothing');
  eq(photoType(windowsProgram()), '', 'a program');
}

// Stage 45: what Show only can play, and the texts it can show.
function testMedia() {
  const box = (brand) => bytes([0, 0, 0, 0x20], 'ftyp', brand, [0, 0, 0, 0]);
  eq(mediaType(box('isom')), 'video/mp4', 'MP4');
  eq(mediaType(box('mp42')), 'video/mp4', 'MP4 version 2');
  eq(mediaType(box('qt  ')), 'video/quicktime', 'QuickTime');
  eq(mediaType(box('M4A ')), 'audio/mp4', 'M4A');
  eq(mediaType(box('heic')), '', 'a HEIC photo');
  eq(mediaType(box('avif')), '', 'an AVIF picture');
  eq(mediaType(bytes([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84], 'webm', [0x42, 0x87])), 'video/webm', 'WebM');
  eq(mediaType(bytes([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x88], 'matroska')), '', 'another Matroska file');
  eq(mediaType(bytes('OggS', [0, 2, 0, 0, 0, 0, 0, 0])), 'audio/ogg', 'Ogg');
  eq(mediaType(bytes('RIFF', [0, 0, 0, 0], 'WAVE')), 'audio/wav', 'WAV');
  eq(mediaType(bytes('RIFF', [0, 0, 0, 0], 'WEBP')), '', 'a WebP photo');
  eq(mediaType(bytes('fLaC', [0, 0, 0, 0x22, 0, 0, 0, 0])), 'audio/flac', 'FLAC');
  eq(mediaType(bytes('ID3', [4, 0, 0, 0, 0, 0, 0, 0, 0])), 'audio/mpeg', 'MP3 with a tag');
  eq(mediaType(bytes([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0, 0, 0, 0, 0])), 'audio/mpeg', 'MP3 frame');
  eq(mediaType(bytes([0xff, 0xf1, 0x50, 0x80, 0, 0, 0, 0, 0, 0, 0, 0])), 'audio/aac', 'AAC in ADTS');
  eq(mediaType(bytes([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), '', 'a JPEG photo');
  eq(mediaType(bytes('%PDF-1.7 and more')), '', 'a PDF');
  eq(mediaType(bytes('ftyp')), '', 'too short to tell');
  eq(mediaType(null), '', 'nothing');
  eq(mediaType(windowsProgram()), '', 'a program');
}

function testText() {
  const enc = (text) => new TextEncoder().encode(text);
  eq(showableText(enc('Hello,\r\nworld\t✓ नमस्ते')), 'Hello,\r\nworld\t✓ नमस्ते', 'UTF-8 text');
  eq(showableText(new Uint8Array(0)), '', 'an empty text');
  eq(showableText(bytes([0xef, 0xbb, 0xbf], 'with a mark')), 'with a mark', 'text after a byte order mark');
  eq(showableText(bytes('one', [0], 'two')), null, 'a NUL byte');
  eq(showableText(bytes([0xc3, 0x28])), null, 'bytes that are not UTF-8');
  eq(showableText(windowsProgram()), null, 'a program');
  eq(showableText(null), null, 'nothing');
}

export async function runFileCheckTest() {
  testNames();
  testTurnedNames();
  testFirstBytes();
  testPhotos();
  testMedia();
  testText();
  console.log('file check test: PASS');
}
