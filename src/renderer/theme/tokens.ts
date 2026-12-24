/** V2 历史教师专用版设计 tokens：4/8px 间距基线、浅灰工作区、深靛蓝/深青主色。 */
export const tokens = {
  color: {
    bgLayout: '#f4f6f9',
    bgSurface: '#ffffff',
    bgSubtle: '#f8fafc',
    border: '#e2e8f0',
    borderStrong: '#cbd5e1',
    text: '#1e293b',
    textSecondary: '#52657a',
    textMuted: '#7c8b9c',
    primary: '#1d3b6b',
    primaryHover: '#274f8c',
    accent: '#0f5c63',
    accentSoft: '#e6f4f4',
    success: '#15803d',
    successBg: '#ecfdf3',
    warning: '#b45309',
    warningBg: '#fff7e6',
    danger: '#b91c1c',
    dangerBg: '#fef2f2',
    infoBg: '#eef4fb',
    siderBg: '#142b4d',
    siderText: 'rgba(255,255,255,0.78)'
  },
  space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 },
  radius: { sm: 6, md: 10, lg: 14 },
  font: {
    body: 14,
    small: 12,
    section: 16,
    pageTitle: 24,
    metric: 28
  },
  shadow: {
    card: '0 1px 2px rgba(15,23,42,0.04), 0 1px 3px rgba(15,23,42,0.06)'
  }
} as const;

export const v2AntdTheme = {
  token: {
    colorPrimary: tokens.color.primary,
    colorInfo: tokens.color.accent,
    colorSuccess: tokens.color.success,
    colorWarning: tokens.color.warning,
    colorError: tokens.color.danger,
    colorInfoBg: tokens.color.infoBg,
    colorInfoBorder: '#d5e3f5',
    colorSuccessBg: tokens.color.successBg,
    colorSuccessBorder: '#b7e4c7',
    colorWarningBg: tokens.color.warningBg,
    colorWarningBorder: '#f6d9a8',
    colorErrorBg: tokens.color.dangerBg,
    colorErrorBorder: '#f5c2c2',
    colorBgLayout: tokens.color.bgLayout,
    colorBgContainer: tokens.color.bgSurface,
    colorText: tokens.color.text,
    colorTextSecondary: tokens.color.textSecondary,
    colorBorder: tokens.color.border,
    colorBorderSecondary: '#eef2f6',
    borderRadius: tokens.radius.sm,
    fontSize: tokens.font.body,
    controlHeight: 34
  },
  components: {
    Layout: { bodyBg: tokens.color.bgLayout, headerBg: tokens.color.bgSurface, siderBg: tokens.color.siderBg },
    Menu: { darkItemBg: tokens.color.siderBg, darkSubMenuItemBg: tokens.color.siderBg, darkItemSelectedBg: '#244a7c', darkItemColor: tokens.color.siderText, darkItemSelectedColor: '#ffffff', itemBorderRadius: 8 },
    Card: { headerFontSize: 14, paddingLG: 16 },
    Table: { headerBg: '#eef4fa', headerColor: tokens.color.primary },
    Tabs: { itemSelectedColor: tokens.color.primary, inkBarColor: tokens.color.primary }
  }
};
