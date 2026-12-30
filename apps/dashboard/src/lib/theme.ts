import { ref } from 'vue';
export type Theme = 'light' | 'dark' | 'system';
export const theme = ref<Theme>((localStorage.getItem('theme') as Theme | null) ?? 'system');
/** Charts draw on canvas and cannot read CSS variables live, so they redraw when this changes. */
export const themeVersion = ref(0);
const media = matchMedia('(prefers-color-scheme: dark)');
function apply() {
  document.documentElement.classList.toggle(
    'dark',
    theme.value === 'dark' || (theme.value === 'system' && media.matches),
  );
  themeVersion.value++;
}
export function setTheme(t: Theme) {
  theme.value = t;
  if (t === 'system') localStorage.removeItem('theme');
  else localStorage.setItem('theme', t);
  apply();
}
media.addEventListener('change', apply);
