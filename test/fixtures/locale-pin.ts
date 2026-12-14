/**
 * Tests assert on the zh-TW (source) text unless they pick a locale themselves: pin the
 * process default for this process and the CLIs / daemons the tests spawn. A test that
 * needs English sets the locale explicitly (setDefaultLocale / withLocale / config.locale).
 */
process.env.TGMUX_LOCALE ??= 'zh-TW';
