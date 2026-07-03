import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchDocumentBlobUrl, listDocuments, uploadDocument } from "../api";
import type { DocType, DocumentOwner, DocumentRecord } from "../types";
import { formatBytes } from "../lib/format";
import { useToast } from "./Toast";
import { AgeBadge, Button, Drawer, EmptyState, Segmented, TableScroll } from "./ui";

const DOC_TYPES: DocType[] = ["passport", "id", "proof_of_address", "other"];

type PreviewState = { doc: DocumentRecord; url: string; type: string };

/** Upload + view KYC / evidence documents attached to a customer OR a case
 *  (ADR 0014). Self-contained: loads its own list, uploads multipart, and
 *  previews/downloads bytes via a bearer-authenticated blob fetch. Reused by the
 *  customer profile hub and the case investigation brief. */
export function DocumentsPanel({
  owner,
  id,
  onCountChange,
}: {
  owner: DocumentOwner;
  id: string;
  onCountChange?: (n: number) => void;
}) {
  const { t } = useTranslation();
  const { toast } = useToast();

  const [docs, setDocs] = useState<DocumentRecord[] | null>(null); // null = loading
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [docType, setDocType] = useState<DocType>("passport");
  const [uploading, setUploading] = useState(false);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // `isActive` guards against an out-of-order resolve clobbering a newer owner's
  // list when `id` changes in place (e.g. switching cases in the brief) — same
  // pattern as the CustomerProfile effect.
  function load(isActive: () => boolean = () => true) {
    setError(null);
    listDocuments(owner, id)
      .then((d) => {
        if (!isActive()) return;
        setDocs(d);
        onCountChange?.(d.length);
      })
      .catch((e) => {
        if (!isActive()) return;
        setDocs([]);
        onCountChange?.(0); // keep the tab badge in sync with the rendered state
        setError(e instanceof Error ? e.message : t("gatewayError"));
      });
  }

  useEffect(() => {
    let active = true;
    setDocs(null);
    load(() => active);
    return () => {
      active = false;
      setPreview((p) => (p ? (URL.revokeObjectURL(p.url), null) : null));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner, id]);

  function uploadErrorCopy(message: string): string {
    if (message.includes("413")) return t("docTooLarge");
    if (message.includes("415") || message.includes("422")) return t("docBadType");
    return t("docUploadFailed");
  }

  async function doUpload() {
    if (!file || uploading) return;
    setUploading(true);
    try {
      await uploadDocument(owner, id, file, docType);
      setFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      toast(t("docUploaded"));
      load();
    } catch (e) {
      toast(uploadErrorCopy(e instanceof Error ? e.message : ""));
    } finally {
      setUploading(false);
    }
  }

  async function openPreview(doc: DocumentRecord) {
    try {
      const { url, type } = await fetchDocumentBlobUrl(owner, id, doc.id);
      setPreview({ doc, url, type });
    } catch {
      toast(t("docOpenFailed"));
    }
  }

  function closePreview() {
    setPreview((p) => (p ? (URL.revokeObjectURL(p.url), null) : null));
  }

  async function download(doc: DocumentRecord) {
    try {
      const { url } = await fetchDocumentBlobUrl(owner, id, doc.id);
      const a = document.createElement("a");
      a.href = url;
      a.download = doc.filename || "document";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      toast(t("docOpenFailed"));
    }
  }

  return (
    <div>
      {/* Upload control */}
      <div
        className="filters"
        style={{ alignItems: "end", gap: 12, marginBottom: 14, flexWrap: "wrap" }}
      >
        <label className="field" style={{ margin: 0 }}>
          <span className="lbl">{t("docPickFile")}</span>
          <input
            ref={fileInputRef}
            type="file"
            className="input"
            accept="application/pdf,image/jpeg,image/png"
            aria-label={t("docPickFile")}
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </label>
        <div className="field" style={{ margin: 0 }}>
          <span className="lbl">{t("docColType")}</span>
          <Segmented<DocType>
            value={docType}
            onChange={setDocType}
            ariaLabel={t("docColType")}
            options={DOC_TYPES.map((d) => ({ value: d, label: t(`docType_${d}` as const) }))}
          />
        </div>
        <Button variant="primary" disabled={!file || uploading} onClick={doUpload}>
          {uploading ? t("docUploading") : t("docUpload")}
        </Button>
      </div>

      {error && (
        <p className="note red" style={{ fontSize: 12.5, marginBottom: 10 }}>
          {error}
        </p>
      )}

      {docs == null ? (
        <p className="muted" style={{ fontSize: 13 }}>
          {t("loading")}
        </p>
      ) : docs.length === 0 ? (
        <EmptyState message={t("docsEmpty")} />
      ) : (
        <TableScroll>
          <table className="tbl">
            <thead>
              <tr>
                <th>{t("docColType")}</th>
                <th>{t("docColName")}</th>
                <th>{t("docColSize")}</th>
                <th>{t("docColBy")}</th>
                <th>{t("docColDate")}</th>
                <th aria-label={t("docColActions")} />
              </tr>
            </thead>
            <tbody>
              {docs.map((d) => (
                <tr key={d.id}>
                  <td>
                    <span className="pill blue">{t(`docType_${d.docType}` as const, d.docType)}</span>
                  </td>
                  <td>{d.filename}</td>
                  <td>{formatBytes(d.sizeBytes)}</td>
                  <td>{d.uploadedBy || "system"}</td>
                  <td>
                    <AgeBadge ts={d.uploadedTs} />
                  </td>
                  <td style={{ textAlign: "end", whiteSpace: "nowrap" }}>
                    <button type="button" className="lnk" onClick={() => openPreview(d)}>
                      {t("docPreview")}
                    </button>{" "}
                    <button type="button" className="lnk" onClick={() => download(d)}>
                      {t("docDownload")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}

      {preview && (
        <Drawer
          title={preview.doc.filename}
          kicker={t(`docType_${preview.doc.docType}` as const, preview.doc.docType)}
          width={720}
          onClose={closePreview}
          ariaLabel={t("docPreview")}
          footer={
            <Button variant="secondary" onClick={() => download(preview.doc)}>
              {t("docDownload")}
            </Button>
          }
        >
          {preview.type.startsWith("image/") ? (
            <img
              src={preview.url}
              alt={preview.doc.filename}
              style={{ maxWidth: "100%", borderRadius: "var(--radius)" }}
            />
          ) : preview.type === "application/pdf" ? (
            <iframe
              title={preview.doc.filename}
              src={preview.url}
              style={{ width: "100%", height: "70vh", border: "1px solid var(--line-2)", borderRadius: "var(--radius)" }}
            />
          ) : (
            <p className="muted" style={{ fontSize: 13 }}>
              {t("docNoPreview")}
            </p>
          )}
        </Drawer>
      )}
    </div>
  );
}
