import React, { useDeferredValue, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useVaultStore, LlmProvider } from '../store/useVaultStore';
import { Loader2, Zap, Cpu, Hash } from 'lucide-react';
import { getVersion } from '@tauri-apps/api/app';
import logo from '../assets/logo.png';
import '../styles/explorer.css';

/** True if `latest` is a strictly greater version than `current`. */
export const isNewerVersion = (latest: string, current: string): boolean => {
  const lParts = latest.replace(/^v/, '').split('.').map(Number);
  const cParts = current.replace(/^v/, '').split('.').map(Number);

  for (let i = 0; i < Math.max(lParts.length, cParts.length); i++) {
    const l = lParts[i] || 0;
    const c = cParts[i] || 0;
    if (l > c) return true;
    if (l < c) return false;
  }
  return false;
};

/** The tag of the latest GitHub release if it is newer than this app, otherwise null. */
export const findNewerRelease = async (): Promise<string | null> => {
  const current = await getVersion();
  const response = await fetch('https://api.github.com/repos/marushin/heymark/releases/latest');
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const latest: string = (await response.json()).tag_name; // e.g., "v1.0.1"
  return isNewerVersion(latest, current) ? latest : null;
};

/** Characters without spaces, and minutes at 500 Korean characters or 200 words a minute. */
export const documentStats = (text: string): { characters: number; minutes: number } => {
  const cjk = text.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g)?.length ?? 0;
  const words = text.match(/[A-Za-z0-9\u00c0-\u024f]+/g)?.length ?? 0;
  const characters = [...text.replace(/\s+/g, '')].length;
  return { characters, minutes: characters === 0 ? 0 : Math.max(1, Math.round(cjk / 500 + words / 200)) };
};

const ENCODING_LABEL: Record<string, string> = {
  'utf-8': 'UTF-8',
  'utf-8-bom': 'UTF-8 BOM',
  'utf-16le': 'UTF-16 LE',
  'utf-16be': 'UTF-16 BE',
  cp949: 'CP949',
};

// Separate from the footer because it follows every keystroke.
const DocumentStats: React.FC = () => {
  const content = useDeferredValue(useVaultStore((s) => (s.isEditing ? s.editContent : s.fileContent)));
  const { characters, minutes } = useMemo(() => documentStats(content), [content]);
  return (
    <span className="footer-stat" title="공백을 뺀 글자 수와 예상 읽는 시간">
      {characters.toLocaleString()}자{minutes > 0 && ` · 약 ${minutes}분`}
    </span>
  );
};

const FileFormat: React.FC = () => {
  const encoding = useVaultStore((s) => s.docMeta?.encoding);
  const crlf = useVaultStore((s) => s.docMeta?.crlf);
  if (!encoding) return null;

  const label = `${ENCODING_LABEL[encoding] ?? encoding} · ${crlf ? 'CRLF' : 'LF'}`;
  if (encoding !== 'cp949') return <span className="footer-stat">{label}</span>;

  const offerConversion = () => {
    const { showConfirm, convertToUtf8 } = useVaultStore.getState();
    showConfirm({
      title: 'UTF-8로 변환',
      message: '이 파일은 CP949(EUC-KR)로 저장되어 있어 이모지 같은 일부 문자를 담을 수 없습니다. UTF-8로 바꿔 저장할까요?',
      confirmLabel: '변환',
      onConfirm: () => void convertToUtf8(),
    });
  };
  return (
    <button className="footer-stat footer-stat-button" onClick={offerConversion} title="Convert to UTF-8">
      {label}
    </button>
  );
};

export const Footer: React.FC = () => {
  const [version, setVersion] = useState<string>('0.0.0');
  const { apiStatus, isProcessing, llmConfigs, activeLlmId, setActiveLlmId, activePath, saveError, setSettingsOpen } =
    useVaultStore(
      useShallow((s) => ({
        apiStatus: s.apiStatus,
        isProcessing: s.isProcessing,
        llmConfigs: s.llmConfigs,
        activeLlmId: s.activeLlmId,
        setActiveLlmId: s.setActiveLlmId,
        activePath: s.tabs[s.activeTabIndex] ?? null,
        saveError: s.saveError,
        setSettingsOpen: s.setSettingsOpen,
      }))
    );

  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);

  const activeConfig = llmConfigs[activeLlmId];

  const checkUpdate = async () => {
    setIsCheckingUpdate(true);
    try {
      setLatestVersion(await findNewerRelease());
    } catch (e) {
      console.error("Failed to check for updates:", e);
    } finally {
      setIsCheckingUpdate(false);
    }
  };

  useEffect(() => {
    getVersion().then(setVersion).catch(e => console.error("Failed to get version:", e));
    void checkUpdate();
    // Check for updates every 24 hours
    const updateInterval = setInterval(checkUpdate, 86400000);
    return () => clearInterval(updateInterval);
  }, []);

  useEffect(() => {
    // Startup and provider changes check the API themselves; this keeps the light current.
    const apiInterval = setInterval(() => {
      if (!document.hidden) void useVaultStore.getState().checkApiStatus();
    }, 30000);
    return () => clearInterval(apiInterval);
  }, [activeLlmId]);

  const getStatusColor = () => {
    switch (apiStatus) {
      case 'connected': return '#4caf50';
      case 'disconnected': return '#f44336';
      case 'error': return '#ff9800';
      default: return '#9e9e9e';
    }
  };

  const getStatusLabel = () => {
    switch (apiStatus) {
      case 'connected': return 'API Connected';
      case 'disconnected': return 'API Disconnected';
      case 'error': return 'API Error';
      case 'checking': return 'Checking...';
      default: return 'Unknown';
    }
  };

  return (
    <footer className="app-footer">
      <div className="footer-left">
        <div className="footer-logo-container">
          <img src={logo} alt="hey, mark!" className="footer-logo-img" />
        </div>
        <span className="footer-app-name">hey, mark!</span>
        <div 
          className={`footer-version-info clickable ${isCheckingUpdate ? 'checking' : ''}`}
          onClick={() => !isCheckingUpdate && checkUpdate()}
          title="Click to check for updates"
        >
          {isCheckingUpdate ? <Loader2 size={10} className="spin" /> : <Hash size={10} />}
          <span>v{version}</span>
        </div>
        {latestVersion && (
          <button 
            className="footer-update-link"
            onClick={() => setSettingsOpen(true)}
            title="Open Settings to update"
          >
            <span className="update-dot" />
            Install new version ({latestVersion})
          </button>
        )}
        {activePath && (
          <div className="footer-path-info">
             <span className="separator">/</span>
             <span className="path-text" title={activePath}>{activePath.split(/[/\\]/).pop()}</span>
          </div>
        )}
        {saveError && (
          <span className="footer-save-error" title={saveError}>
            저장 실패: {saveError}
          </span>
        )}
      </div>

      <div className="footer-center">
        {isProcessing ? (
          <div className="working-indicator">
            <Loader2 size={12} className="spin" />
            <span>Working...</span>
          </div>
        ) : (
          <div className="api-selector-container">
             <button 
              className="api-dropdown-trigger" 
              onClick={() => setIsMenuOpen(!isMenuOpen)}
             >
              <Cpu size={12} style={{ opacity: 0.5 }} />
              <span className="active-provider-name">
                {activeLlmId === 'local' ? 'Local AI' : activeLlmId.toUpperCase()}
              </span>
              <span className="model-name">{activeConfig.model}</span>
             </button>

             {isMenuOpen && (
               <>
                 <div className="menu-backdrop" onClick={() => setIsMenuOpen(false)} />
                 <div className="api-dropdown-menu">
                   {(Object.keys(llmConfigs) as LlmProvider[]).map(id => (
                     <button 
                      key={id}
                      className={`api-menu-item ${id === activeLlmId ? 'active' : ''}`}
                      onClick={() => {
                        setActiveLlmId(id);
                        setIsMenuOpen(false);
                      }}
                     >
                       <span className="id-label">{id === 'local' ? 'Local AI' : id.toUpperCase()}</span>
                       <span className="model-label">{llmConfigs[id].model}</span>
                     </button>
                   ))}
                 </div>
               </>
             )}
          </div>
        )}
      </div>

      <div className="footer-right">
        {activePath && <DocumentStats />}
        {activePath && <FileFormat />}
        <div className="api-status-container" title={getStatusLabel()}>
          <div 
            className={`status-breather ${apiStatus === 'connected' ? 'pulsing' : ''}`}
            style={{ backgroundColor: getStatusColor() }}
          />
          <span className="status-label">{apiStatus.toUpperCase()}</span>
          <Zap size={10} style={{ marginLeft: '4px', opacity: 0.6 }} />
        </div>
      </div>
    </footer>
  );
};
