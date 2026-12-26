import { useEffect } from 'react';
import {
  CustomFont,
  createFontFamily,
  getFontFormat,
  getFontId,
  getMimeType,
  mountCustomFont,
  unmountCustomFont,
} from '@/styles/fonts';
import { runWithConcurrency } from '@/utils/concurrency';
import { withTimeout } from '@/services/ai/utils/retry';
import { getFilename } from '@/utils/path';
import { readAndClose } from '@/utils/file';
import { parseFontInfo } from '@/utils/font';
import { useTranslation } from '@/hooks/useTranslation';
import { saveSysSettings } from '@/helpers/settings';
import { eventDispatcher } from '@/utils/event';
import { useEnv } from '@/context/EnvContext';
import { useSettingsStore } from '@/store/settingsStore';
import { useCustomFontStore } from '@/store/customFontStore';

/**
 * Hydrate the custom-font store from persisted `settings.customFonts`.
 *
 * The reader hydrates the store inside FoliateViewer when a book opens,
 * and `useReplicaPull` hydrates it during a sync — but that pull is
 * gated on a signed-in user. Without this hook, opening Settings
 * straight from the library (no book opened, no account) leaves the
 * store empty, so imported custom fonts vanish from the Font panel
 * after an app restart until a book is opened. Mount this on the
 * library page so the panel always sees the persisted fonts.
 */
export const useCustomFonts = () => {
  const { envConfig, appService } = useEnv();
  const { settings } = useSettingsStore();
  const { loadCustomFonts } = useCustomFontStore();

  useEffect(() => {
    if (!appService) return;
    if (!settings?.customFonts) return;
    void loadCustomFonts(envConfig);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appService, settings?.customFonts, envConfig]);
};

export const useSaveFontLinks = () => {
  const { envConfig } = useEnv();
  const _ = useTranslation();
  return async (paths: string[]) => {
    if (useCustomFontStore.getState().savingLinks) return false;
    const previous = useSettingsStore.getState().settings.linkedFontPaths;
    if (!paths.length && !previous?.length) return true;
    useCustomFontStore.setState({ savingLinks: true });
    try {
      await saveSysSettings(envConfig, 'linkedFontPaths', paths);
      return true;
    } catch {
      const { settings, setSettings } = useSettingsStore.getState();
      if (settings.linkedFontPaths === paths)
        setSettings({ ...settings, linkedFontPaths: previous });
      eventDispatcher.dispatch('toast', { type: 'error', message: _('Failed to save font links') });
      return false;
    } finally {
      useCustomFontStore.setState({ savingLinks: false });
    }
  };
};

// Load once per window, even when several books are open.
export const useLinkedFonts = () => {
  const { appService } = useEnv();
  const paths = useSettingsStore((s) => s.settings.linkedFontPaths);

  useEffect(() => {
    if (!appService?.isDesktopApp) return;
    const previous = useCustomFontStore.getState().linkedFonts;
    if (!paths?.length && !previous.length) return;
    let cancelled = false;
    const loaded = new Map(previous.filter((font) => font.loaded).map((font) => [font.path, font]));
    const next = new Map<string, CustomFont>();
    for (const path of paths ?? []) {
      if (!/^(?:[a-z]:[\\/]|\/|\\\\).+\.(ttf|otf|woff2?)$/is.test(path)) continue;
      next.set(
        path,
        loaded.get(path) ?? { id: 'linked-' + getFontId(path), path, name: getFilename(path) },
      );
    }
    for (const font of previous) {
      if (font.blobUrl && !next.has(font.path)) {
        URL.revokeObjectURL(font.blobUrl);
        unmountCustomFont(document, font);
      }
    }
    const publish = () => useCustomFontStore.setState({ linkedFonts: [...next.values()] });
    publish();

    void runWithConcurrency([...next.values()], 4, async (font) => {
      if (cancelled || font.loaded) return;
      const { id, path, name } = font;
      try {
        const bytes = await withTimeout(
          appService.openFile(path, 'None').then(readAndClose),
          15_000,
        );
        if (cancelled) return;
        await new FontFace(id, bytes).load();
        if (cancelled) return;
        const info = parseFontInfo(bytes, name);
        info.family = createFontFamily(info.family);
        const blob = new Blob([bytes], { type: getMimeType(getFontFormat(path)) });
        const blobUrl = URL.createObjectURL(blob);
        const ready = { ...info, id, path, loaded: true, blobUrl };
        next.set(path, ready);
        mountCustomFont(document, ready);
      } catch {
        if (cancelled) return;
        const url = next.get(path)?.blobUrl;
        if (url) URL.revokeObjectURL(url);
        next.set(path, { ...font, unavailable: true });
      }
      publish();
    });
    return () => {
      cancelled = true;
    };
  }, [appService, paths]);
};
