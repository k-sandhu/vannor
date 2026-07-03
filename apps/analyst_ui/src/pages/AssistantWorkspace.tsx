import { useTranslation } from "react-i18next";
import { AssistantPanel } from "../components/AssistantPanel";
import { SectionHeader } from "../components/ui";

/** Full-screen assistant workspace. The chat implementation is shared with the
 * drawer launcher so ADR 0012 auth, streaming, history recall and deep-links
 * stay in one place. */
export function AssistantWorkspace() {
  const { t } = useTranslation();

  return (
    <>
      <SectionHeader title={t("assistantTitle")} subtitle={t("assistantSubtitle")} />
      <AssistantPanel open onClose={() => {}} variant="workspace" />
    </>
  );
}
