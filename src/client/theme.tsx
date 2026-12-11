import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { Palette } from 'lucide-react';

const themes = {
  light: 'Sáng',
  dark: 'Tối',
  lavender: 'Tím oải hương',
  sand: 'Cát ấm',
} as const;

type Theme = keyof typeof themes;

function isTheme(value: string | null): value is Theme {
  return value !== null && Object.prototype.hasOwnProperty.call(themes, value);
}

function readTheme(): Theme {
  try {
    const saved = window.localStorage.getItem('pp_theme');
    if (isTheme(saved)) return saved;
  } catch {
    // Storage can be unavailable in private browsing.
  }
  return 'light';
}

const ThemeContext = createContext<{ theme: Theme; selectTheme: (theme: Theme) => void } | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState(readTheme);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    const color = getComputedStyle(root).getPropertyValue('--bg-canvas').trim();
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', color);
  }, [theme]);

  function selectTheme(value: Theme) {
    setTheme(value);
    try {
      window.localStorage.setItem('pp_theme', value);
    } catch {
      // The selected theme still applies to this page.
    }
  }

  return <ThemeContext.Provider value={{ theme, selectTheme }}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (!context) throw new Error('ThemeProvider is required');
  return context;
}

export function ThemePicker() {
  const { theme, selectTheme } = useTheme();
  return (
    <label className="btn btn-sm theme-picker" title={`Chọn giao diện · ${themes[theme]}`}>
      <Palette size={15} aria-hidden="true" />
      <span aria-hidden="true">{themes[theme]}</span>
      <select
        aria-label="Chọn giao diện"
        value={theme}
        onChange={({ currentTarget }) => {
          if (isTheme(currentTarget.value)) selectTheme(currentTarget.value);
        }}
      >
        {Object.entries(themes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </label>
  );
}
