import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fchmodSync,
  constants as fsConstants,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** An owned private (0700) real directory; nothing about its contents. */
export function assertPrivateDirectory(directory: string): void {
  const stat = lstatSync(directory);
  if (
    !stat.isDirectory() ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw Error('Private directory must be an owned 0700 directory, not a symlink');
}

/** Writes a file only its owner can read, whole or not at all: a private temp file, then a rename. */
export function writePrivateFile(filePath: string, text: string): void {
  const content = Buffer.from(text, 'utf8');
  const tmpPath = join(dirname(filePath), `.${basename(filePath)}.${randomUUID()}.tmp`);
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, flags, 0o600);
    fchmodSync(fd, 0o600);
    let offset = 0;
    while (offset < content.length) {
      offset += writeSync(fd, content, offset, content.length - offset);
    }
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close error */
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup error */
    }
    throw error;
  }
}
