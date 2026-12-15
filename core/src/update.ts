/**
 * Обновления приложения.
 *
 * APK собирается в CI и публикуется ассетом релиза на GitHub. Здесь — только
 * сравнение версий и получение ссылки: саму загрузку и системный установщик
 * вызывает нативная часть (Android не даёт ставить APK без подтверждения).
 */
import { httpGet } from './transport/http';

export interface ReleaseInfo {
  /** Версия без ведущей «v», например 1.3.8 */
  version: string;
  tag: string;
  /** Прямая ссылка на APK в ассетах релиза */
  apkUrl?: string;
  /** Страница релиза — запасной путь, если ассета нет */
  pageUrl: string;
  notes?: string;
  size?: number;
}

export const REPO = 'kos19191/busbus';

/** «v1.3.8-debug» → [1, 3, 8] */
export function parseVersion(text: string): number[] {
  const clean = String(text).trim().replace(/^v/i, '');
  const nums = clean.match(/\d+/g) ?? [];
  return [Number(nums[0] ?? 0), Number(nums[1] ?? 0), Number(nums[2] ?? 0)];
}

/** Новая ли версия: сравнение по числам, а не по строкам («1.10» > «1.9»). */
export function isNewer(latest: string, current: string): boolean {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

/** Последний релиз с ассетом APK. null — сети или релизов нет. */
export async function fetchLatestRelease(timeoutMs = 12000): Promise<ReleaseInfo | null> {
  try {
    const res = await httpGet(`https://api.github.com/repos/${REPO}/releases/latest`, {
      timeoutMs,
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (res.status !== 200) return null;
    const data = JSON.parse(res.text) as {
      tag_name?: string;
      html_url?: string;
      body?: string;
      assets?: { name?: string; browser_download_url?: string; size?: number }[];
    };
    const tag = data.tag_name ?? '';
    if (!tag) return null;
    const apk = (data.assets ?? []).find((a) => (a.name ?? '').endsWith('.apk'));
    return {
      version: tag.replace(/^v/i, ''),
      tag,
      apkUrl: apk?.browser_download_url,
      pageUrl: data.html_url ?? `https://github.com/${REPO}/releases`,
      notes: data.body,
      size: apk?.size,
    };
  } catch {
    return null;
  }
}
