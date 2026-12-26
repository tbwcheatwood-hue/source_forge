import { useCallback, useState } from 'react';
import type {
  ConnectionTest, ModelCapabilities, ModelInfo, ProviderKind, SourceForgeApi,
} from '../../shared/contracts';
import { capIsToolReady, cleanError } from '../lib';

interface ProviderHookDeps {
  api: SourceForgeApi;
  getSettings: () => { provider: ProviderKind; providers: Record<ProviderKind, { model: string }> };
  toast: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void;
}

/** Provider connectivity, model lists and capability probes (low-frequency UI state). */
export function useProviders({ api, getSettings, toast }: ProviderHookDeps) {
  const [providerStatuses, setProviderStatuses] = useState<Record<ProviderKind, ConnectionTest | null>>({ lmstudio: null, temuborg: null });
  const [models, setModels] = useState<Record<ProviderKind, ModelInfo[]>>({ lmstudio: [], temuborg: [] });
  const [caps, setCaps] = useState<ModelCapabilities[]>([]);
  const [providerBusy, setProviderBusy] = useState<Record<ProviderKind, boolean>>({ lmstudio: false, temuborg: false });
  const [probeRunning, setProbeRunning] = useState(false);

  const mergeCap = useCallback((cap: ModelCapabilities) => {
    setCaps((prev) => [cap, ...prev.filter((c) => !(c.provider === cap.provider && c.model === cap.model))]);
  }, []);

  const refreshProvider = useCallback(async (kind: ProviderKind, model?: string) => {
    setProviderBusy((p) => ({ ...p, [kind]: true }));
    try {
      const [status, list] = await Promise.all([api.providers.status(kind), api.providers.listModels(kind)]);
      setProviderStatuses((p) => ({ ...p, [kind]: status }));
      setModels((p) => ({ ...p, [kind]: list.models }));
      const wanted = model ?? getSettings().providers[kind].model;
      if (wanted) {
        const cap = await api.providers.getCapabilities(kind, wanted);
        if (cap) mergeCap(cap);
      }
    } catch (err) {
      toast('error', cleanError(err));
    } finally {
      setProviderBusy((p) => ({ ...p, [kind]: false }));
    }
  }, [api, getSettings, mergeCap, toast]);

  const probeSelectedModel = useCallback(async (kind?: ProviderKind, modelOverride?: string): Promise<ModelCapabilities | null> => {
    const current = getSettings();
    const activeKind = kind ?? current.provider;
    const model = modelOverride ?? current.providers[activeKind].model;
    if (!model) {
      toast('warning', 'Select a model first.');
      return null;
    }
    setProbeRunning(true);
    try {
      const cap = await api.providers.probeModel(activeKind, model);
      mergeCap(cap);
      if (capIsToolReady(cap)) toast('success', `${model} is verified for tool use.`);
      else if (cap.completionOk) toast('warning', `${model} can chat, but it is not verified for reliable tool use. Build mode stays off for it.`);
      else toast('error', cap.error ? `Model probe failed: ${cap.error}` : 'Model probe failed.');
      return cap;
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    } finally {
      setProbeRunning(false);
    }
  }, [api, getSettings, mergeCap, toast]);

  return {
    providerStatuses, setProviderStatuses,
    models, setModels,
    caps, setCaps, mergeCap,
    providerBusy,
    probeRunning,
    refreshProvider,
    probeSelectedModel,
  };
}
