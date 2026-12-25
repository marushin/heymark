import React from 'react';
import { Search, Settings, Folders, Star, Sun, Moon, ListTree, Link2 } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useVaultStore } from '../store/useVaultStore';
import { SidebarView, SidePanelView } from '../store/uiSlice';

const VIEWS: { id: SidebarView; title: string; Icon: typeof Search }[] = [
  { id: 'explorer', title: 'Files', Icon: Folders },
  { id: 'search', title: 'Search (Ctrl+Shift+F)', Icon: Search },
  { id: 'bookmarks', title: 'Bookmarks', Icon: Star },
];

const PANELS: { id: SidePanelView; title: string; Icon: typeof Search }[] = [
  { id: 'outline', title: 'Outline', Icon: ListTree },
  { id: 'backlinks', title: 'Backlinks', Icon: Link2 },
];

export const LeftRibbon: React.FC = () => {
  const { sidebarView, setSidebarView, sidePanel, setSidePanel, theme, setTheme, setSettingsOpen } = useVaultStore(
    useShallow((s) => ({
      sidebarView: s.sidebarView,
      setSidebarView: s.setSidebarView,
      sidePanel: s.sidePanel,
      setSidePanel: s.setSidePanel,
      theme: s.theme,
      setTheme: s.setTheme,
      setSettingsOpen: s.setSettingsOpen,
    }))
  );

  return (
    <aside className="left-ribbon">
      {VIEWS.map(({ id, title, Icon }) => (
        <div
          key={id}
          className={`ribbon-item ${sidebarView === id ? 'active' : ''}`}
          onClick={() => setSidebarView(id)}
          title={title}
        >
          <Icon size={20} />
        </div>
      ))}

      <div className="ribbon-bottom">
        {PANELS.map(({ id, title, Icon }) => (
          <div
            key={id}
            className={`ribbon-item ${sidePanel === id ? 'active' : ''}`}
            onClick={() => setSidePanel(sidePanel === id ? null : id)}
            title={title}
          >
            <Icon size={20} />
          </div>
        ))}
        <div
          className="ribbon-item"
          onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          title="Toggle Theme"
        >
          {theme === 'dark' ? <Sun size={20} /> : <Moon size={20} />}
        </div>
        <div className="ribbon-item" onClick={() => setSettingsOpen(true)} title="Settings">
          <Settings size={20} />
        </div>
      </div>
    </aside>
  );
};
