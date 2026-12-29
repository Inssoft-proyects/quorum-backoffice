/**
 * Genera index.html y manual-quorum-backoffice.docx a partir de content.mjs
 * y de las capturas en assets/screenshots + recorrido-con-puntero.webm.
 * Uso: node docs/user_manual/build-doc.mjs
 */
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildDocx } from '/planQuorum/dev/tools/user-manual-kit/lib/docx.mjs';
import { title, subtitle, meta, docxSections, buildHtml } from './content.mjs';

export async function buildManual(dir = path.dirname(fileURLToPath(import.meta.url))) {
  const docxBytes = await buildDocx({
    output: path.join(dir, 'manual-quorum-backoffice.docx'),
    baseDir: dir,
    title,
    subtitle,
    meta,
    sections: docxSections(),
  });
  await writeFile(path.join(dir, 'index.html'), buildHtml(), 'utf8');
  return { docxBytes };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const { docxBytes } = await buildManual(dir);
  console.log(`HTML + DOCX listos (${docxBytes} bytes docx)`);
}
