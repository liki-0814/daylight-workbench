import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function commandEnvironment(home, names = ['codex', 'qodercli', 'pi']) {
  const bin = path.join(home, 'bin');
  await mkdir(bin, { recursive: true });
  for (const name of names) {
    await writeFile(path.join(bin, name), '#!/bin/sh\nexit 91\n', { mode: 0o700, flag: 'wx' });
  }
  return { HOME: home, PATH: bin };
}
