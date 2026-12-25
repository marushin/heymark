import React from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-shell";
import { X, RefreshCw } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useVaultStore, LlmProvider } from "../store/useVaultStore";
import { findNewerRelease } from "./Footer";
import "../styles/explorer.css";

const RELEASES_URL = "https://github.com/marushin/heymark/releases/";

type UpdateState =
  | { step: "idle" | "checking" | "latest" }
  | { step: "available"; version: string; notes: string }
  | { step: "installing"; percent: number | null }
  /** Newer version that this copy cannot install itself (portable exe, or no signed update). */
  | { step: "manual"; version: string }
  | { step: "failed"; message: string };

const UpdateSection: React.FC = () => {
  const [state, setState] = React.useState<UpdateState>({ step: "idle" });

  const check = async () => {
    setState({ step: "checking" });
    try {
      const update = await invoke<{ version: string; notes: string } | null>("check_update");
      if (update) {
        setState({ step: "available", ...update });
        return;
      }
    } catch (e) {
      console.error("In-app update check failed, asking GitHub instead:", e);
    }
    try {
      const version = await findNewerRelease();
      setState(version ? { step: "manual", version } : { step: "latest" });
    } catch (e) {
      setState({ step: "failed", message: `업데이트를 확인하지 못했습니다. (${String(e)})` });
    }
  };

  const install = async () => {
    const { flushPendingSave, flushApiKeys, showToast } = useVaultStore.getState();
    // The installer ends this process, so nothing may be left unsaved.
    if (!(await flushPendingSave())) {
      showToast("저장하지 못한 내용이 있어 업데이트를 시작하지 않았습니다.", "error");
      return;
    }
    await flushApiKeys();
    setState({ step: "installing", percent: null });
    try {
      const progress = new Channel<{ downloaded: number; total: number | null }>();
      progress.onmessage = ({ downloaded, total }) =>
        setState({ step: "installing", percent: total ? Math.min(100, Math.round((downloaded / total) * 100)) : null });
      await invoke("install_update", { progress });
    } catch (e) {
      setState({ step: "failed", message: `업데이트를 설치하지 못했습니다. (${String(e)})` });
    }
  };

  const releaseLink = (
    <button className="dialog-btn" onClick={() => void open(RELEASES_URL)}>릴리스 페이지 열기</button>
  );

  return (
    <div className="setting-group">
      <label>Updates</label>
      {state.step === "latest" && <p className="dialog-note">최신 버전을 쓰고 있습니다.</p>}
      {state.step === "available" && (
        <>
          <p className="dialog-text">새 버전 {state.version}을 설치할 수 있습니다. 설치하면 앱이 다시 시작됩니다.</p>
          {state.notes && <pre className="update-notes">{state.notes}</pre>}
        </>
      )}
      {state.step === "manual" && (
        <p className="dialog-text">새 버전 {state.version}이 있습니다. 릴리스 페이지에서 내려받아 설치하세요.</p>
      )}
      {state.step === "installing" && (
        <>
          <p className="dialog-text">내려받는 중{state.percent !== null && ` ${state.percent}%`}</p>
          <progress className="update-progress" max={100} value={state.percent ?? undefined} />
        </>
      )}
      {state.step === "failed" && <p className="dialog-error">{state.message}</p>}
      <div className="dialog-actions">
        {state.step === "available" && (
          <button className="dialog-btn primary" onClick={install}>지금 설치</button>
        )}
        {(state.step === "manual" || state.step === "failed") && releaseLink}
        {state.step !== "available" && state.step !== "installing" && (
          <button className="dialog-btn" onClick={check} disabled={state.step === "checking"}>
            {state.step === "checking" ? "확인하는 중" : "업데이트 확인"}
          </button>
        )}
      </div>
    </div>
  );
};

export const SettingsModal: React.FC = () => {
  const {
    isSettingsOpen,
    setSettingsOpen,
    llmConfigs,
    setLlmConfig,
    activeLlmId,
    setActiveLlmId,
    availableModels,
    fetchAvailableModels,
    skin,
    setSkin,
    setTheme,
    showSidebarLogo,
    setShowSidebarLogo
  } = useVaultStore(
    useShallow((s) => ({
      isSettingsOpen: s.isSettingsOpen,
      setSettingsOpen: s.setSettingsOpen,
      llmConfigs: s.llmConfigs,
      setLlmConfig: s.setLlmConfig,
      activeLlmId: s.activeLlmId,
      setActiveLlmId: s.setActiveLlmId,
      availableModels: s.availableModels,
      fetchAvailableModels: s.fetchAvailableModels,
      skin: s.skin,
      setSkin: s.setSkin,
      setTheme: s.setTheme,
      showSidebarLogo: s.showSidebarLogo,
      setShowSidebarLogo: s.setShowSidebarLogo,
    }))
  );

  const [selectedProvider, setSelectedProvider] = React.useState<LlmProvider>(activeLlmId);
  const [isFetching, setIsFetching] = React.useState(false);
  // Whether the free-text model input is shown. Kept separate from the model value so that
  // typing the first character does not hide the input (F-18).
  const [customModel, setCustomModel] = React.useState(false);

  React.useEffect(() => {
    if (!isSettingsOpen) return;
    const list = availableModels[selectedProvider] ?? [];
    setCustomModel(list.length > 0 && !list.includes(llmConfigs[selectedProvider].model));
  }, [isSettingsOpen, selectedProvider]);

  // Auto-fetch models when provider is selected or modal opens
  React.useEffect(() => {
    if (isSettingsOpen) {
      const config = llmConfigs[selectedProvider];
      const hasAccessInfo = selectedProvider === 'local' ? !!config.endpoint : !!config.apiKey;

      // Auto-fetch if list is empty and we have basic info
      if (hasAccessInfo && (!availableModels[selectedProvider] || availableModels[selectedProvider].length === 0)) {
        handleRefreshModels();
      }
    }
  }, [isSettingsOpen, selectedProvider]);

  const handleRefreshModels = async () => {
    setIsFetching(true);
    await fetchAvailableModels(selectedProvider);
    setIsFetching(false);
  };

  // Sync selected provider with active when modal opens
  React.useEffect(() => {
    if (isSettingsOpen) {
      setSelectedProvider(activeLlmId);
    }
  }, [isSettingsOpen, activeLlmId]);

  const handleClose = () => {
    void useVaultStore.getState().flushApiKeys();
    setSettingsOpen(false);
  };

  const handleSkinChange = (newSkin: 'modern' | 'norton' | 'terminal') => {
    setSkin(newSkin);
    // Force dark mode for retro skins as they are designed for dark backgrounds
    if (newSkin === 'norton' || newSkin === 'terminal') {
      setTheme('dark');
    }
  };

  if (!isSettingsOpen) return null;

  const currentConfig = llmConfigs[selectedProvider];

  return (
    <div className="modal-overlay">
      <div className="modal-content">
        <div className="modal-header">
          <h2>Settings</h2>
          <button
            className="icon-button"
            onClick={handleClose}
            title="Close"
          >
            <X size={20} />
          </button>
        </div>
        <div className="modal-body">
          <div className="setting-group">
            <label>API Provider</label>
            <select
              className="text-input"
              value={selectedProvider}
              onChange={(e) => setSelectedProvider(e.target.value as LlmProvider)}
            >
              <option value="local">Local AI</option>
              <option value="openai">OpenAI</option>
              <option value="claude">Claude (Anthropic)</option>
              <option value="gemini">Gemini (Google)</option>
            </select>
          </div>

          <div className="provider-settings-box">
            <div className="provider-badge">{selectedProvider.toUpperCase()} Configuration</div>

            {selectedProvider === 'local' && (
              <div className="setting-group">
                <label>Endpoint URL</label>
                <input
                  type="text"
                  className="text-input"
                  value={currentConfig.endpoint}
                  onChange={(e) => setLlmConfig(selectedProvider, { endpoint: e.target.value })}
                  placeholder="http://127.0.0.1:1234"
                />
              </div>
            )}

            {(selectedProvider === 'openai' || selectedProvider === 'claude' || selectedProvider === 'gemini') && (
              <div className="setting-group">
                <label>API Key</label>
                <input
                  type="password"
                  className="text-input"
                  value={currentConfig.apiKey}
                  onChange={(e) => setLlmConfig(selectedProvider, { apiKey: e.target.value })}
                  onBlur={() => void useVaultStore.getState().flushApiKeys()}
                  placeholder="Paste your API key here"
                  autoComplete="off"
                />
                <p className="dialog-note">키는 설정 파일이 아니라 OS 키체인(Windows 자격 증명 관리자, macOS 키체인)에 저장됩니다.</p>
              </div>
            )}

            <div className="setting-group">
              <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                Model
                <button
                  className="refresh-btn"
                  onClick={handleRefreshModels}
                  disabled={isFetching}
                  title="Refresh model list"
                >
                  <RefreshCw size={12} className={isFetching ? 'spin' : ''} />
                </button>
              </label>

              {availableModels[selectedProvider]?.length > 0 ? (
                <select
                  className="text-input"
                  value={customModel ? 'custom' : currentConfig.model}
                  onChange={(e) => {
                    if (e.target.value === 'custom') {
                      setCustomModel(true);
                    } else {
                      setCustomModel(false);
                      setLlmConfig(selectedProvider, { model: e.target.value });
                    }
                  }}
                >
                  {availableModels[selectedProvider].map(m => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                  <option value="custom">-- Direct Entry --</option>
                </select>
              ) : (
                <input
                  type="text"
                  className="text-input"
                  value={currentConfig.model}
                  onChange={(e) => setLlmConfig(selectedProvider, { model: e.target.value })}
                  placeholder="e.g. gpt-4o"
                />
              )}

              {customModel && availableModels[selectedProvider]?.length > 0 && (
                <input
                  type="text"
                  className="text-input"
                  style={{ marginTop: '4px' }}
                  value={currentConfig.model === 'custom' ? '' : currentConfig.model}
                  onChange={(e) => setLlmConfig(selectedProvider, { model: e.target.value })}
                  placeholder="Enter model name manually"
                />
              )}
            </div>

            <button
              className={`action-btn ${activeLlmId === selectedProvider ? 'secondary' : 'primary-outline'}`}
              style={{ marginTop: '8px' }}
              onClick={() => setActiveLlmId(selectedProvider)}
              disabled={activeLlmId === selectedProvider}
            >
              {activeLlmId === selectedProvider ? "Currently Active" : "Set as Active Provider"}
            </button>
          </div>
          <div className="setting-group">
            <label>Appearance / Skin</label>
            <div className="skin-options">
              <button
                className={`skin-option ${skin === 'modern' ? 'active' : ''}`}
                onClick={() => handleSkinChange('modern')}
              >
                Modern
              </button>
              <button
                className={`skin-option ${skin === 'norton' ? 'active' : ''}`}
                onClick={() => handleSkinChange('norton')}
              >
                Norton Commander
              </button>
              <button
                className={`skin-option ${skin === 'terminal' ? 'active' : ''}`}
                onClick={() => handleSkinChange('terminal')}
              >
                Matrix Terminal
              </button>
            </div>
          </div>
          <div className="setting-group">
            <label>Someone's Options</label>
            <label className="toggle-container">
              <input
                type="checkbox"
                className="toggle-input"
                checked={showSidebarLogo}
                onChange={(e) => setShowSidebarLogo(e.target.checked)}
              />
              <div className="toggle-switch"></div>
              <span className="toggle-label">Bye Mark...</span>
            </label>
          </div>
          <UpdateSection />
        </div>
        <div className="modal-footer">
          <button
            className="action-btn primary"
            onClick={handleClose}
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
