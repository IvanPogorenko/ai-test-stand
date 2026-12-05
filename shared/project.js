import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const validPath = /^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:html|css|js|mjs)$/;
const windowsReserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function projectFromResponse(content) {
  if (typeof content !== 'string') throw new Error('В ответе API нет текста приложения');
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(content.trim());
  return JSON.parse(fenced ? fenced[1] : content);
}

export async function saveProject(directory, project) {
  if (!Array.isArray(project?.files) || project.files.length < 1 || project.files.length > 100) {
    throw new Error('Ответ должен содержать от 1 до 100 файлов');
  }
  const seen = new Set();
  let bytes = 0;
  for (const file of project.files) {
    if (typeof file?.path !== 'string' || file.path.length > 160 || !validPath.test(file.path) ||
        file.path.split(/[/.]/).some((part) => windowsReserved.test(part)) ||
        typeof file.content !== 'string') throw new Error('Недопустимый файл проекта');
    const key = file.path.toLowerCase();
    if (seen.has(key)) throw new Error('Повторяющийся путь: ' + file.path);
    seen.add(key);
    bytes += Buffer.byteLength(file.content);
  }
  if (!project.files.some(({ path }) => path === 'index.html')) throw new Error('Нужен корневой index.html');
  if (bytes > 2_000_000) throw new Error('Превышен размер проекта');
  for (const {path, content} of project.files) {
    const destination = join(directory, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, content, 'utf8');
  }
}
