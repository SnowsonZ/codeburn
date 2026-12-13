extern void codeburn_install_english_test_baseline(void);

// Force the linker to retain this object in both SwiftPM test runners.
void codeburn_locale_test_bootstrap(void) {}

__attribute__((constructor)) static void install_locale_baseline(void) {
    codeburn_install_english_test_baseline();
}
