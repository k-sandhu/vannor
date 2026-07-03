import { useTranslation } from "react-i18next";

/** Segmented EN / عربي toggle. Switching to Arabic flips the document to RTL. */
export function LanguageToggle() {
  const { t, i18n } = useTranslation();
  const ar = i18n.language === "ar";
  return (
    <div className="langtoggle" role="group" aria-label={t("toggleLanguage")}>
      <button
        type="button"
        className={ar ? "" : "on"}
        aria-pressed={!ar}
        onClick={() => i18n.changeLanguage("en")}
      >
        EN
      </button>
      <button
        type="button"
        lang="ar"
        className={ar ? "on" : ""}
        aria-pressed={ar}
        onClick={() => i18n.changeLanguage("ar")}
      >
        عربي
      </button>
    </div>
  );
}
