import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen as rtl, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../auth", () => ({ freshToken: vi.fn(async () => "tok") }));

const listDocuments = vi.fn();
const uploadDocument = vi.fn();
const fetchDocumentBlobUrl = vi.fn();

vi.mock("../api", () => ({
  listDocuments: (...a: unknown[]) => listDocuments(...a),
  uploadDocument: (...a: unknown[]) => uploadDocument(...a),
  fetchDocumentBlobUrl: (...a: unknown[]) => fetchDocumentBlobUrl(...a),
}));

import "../i18n";
import { DocumentsPanel } from "./DocumentsPanel";
import { ToastProvider } from "./Toast";

const DOC = {
  id: "d1",
  ownerType: "customer",
  ownerId: "cu1",
  docType: "passport",
  filename: "passport.pdf",
  contentType: "application/pdf",
  sizeBytes: 2048,
  uploadedBy: "analyst1",
  uploadedTs: Date.now(),
  sha256: "abc",
};

function pdf() {
  return new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], "p.pdf", {
    type: "application/pdf",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  listDocuments.mockResolvedValue([]);
  uploadDocument.mockResolvedValue(DOC);
  fetchDocumentBlobUrl.mockResolvedValue({ url: "blob:doc", type: "application/pdf" });
  URL.createObjectURL = vi.fn(() => "blob:doc");
  URL.revokeObjectURL = vi.fn();
});

describe("DocumentsPanel", () => {
  it("renders the document list with metadata columns", async () => {
    listDocuments.mockResolvedValue([DOC]);
    render(<DocumentsPanel owner="customers" id="cu1" />);
    expect(await rtl.findByText("passport.pdf")).toBeInTheDocument();
    expect(rtl.getByText("2 KB")).toBeInTheDocument();
    expect(rtl.getByText("analyst1")).toBeInTheDocument();
    expect(listDocuments).toHaveBeenCalledWith("customers", "cu1");
  });

  it("shows the empty state when there are no documents", async () => {
    render(<DocumentsPanel owner="cases" id="c1" />);
    expect(await rtl.findByText(/No documents attached/i)).toBeInTheDocument();
    expect(listDocuments).toHaveBeenCalledWith("cases", "c1");
  });

  it("reports the count to the parent for the tab badge", async () => {
    listDocuments.mockResolvedValue([DOC]);
    const onCount = vi.fn();
    render(<DocumentsPanel owner="customers" id="cu1" onCountChange={onCount} />);
    await waitFor(() => expect(onCount).toHaveBeenCalledWith(1));
  });

  it("uploads a file then refreshes the list", async () => {
    const user = userEvent.setup();
    render(<DocumentsPanel owner="customers" id="cu1" />);
    await rtl.findByText(/No documents attached/i);

    const file = pdf();
    await user.upload(rtl.getByLabelText("Choose a file (PDF, JPEG, PNG)"), file);
    await user.click(rtl.getByRole("button", { name: "Upload" }));

    await waitFor(() =>
      expect(uploadDocument).toHaveBeenCalledWith("customers", "cu1", file, "passport"),
    );
    // initial load + post-upload refresh
    expect(listDocuments).toHaveBeenCalledTimes(2);
  });

  it("previews a PDF inline in a drawer", async () => {
    listDocuments.mockResolvedValue([DOC]);
    const user = userEvent.setup();
    render(<DocumentsPanel owner="customers" id="cu1" />);
    await rtl.findByText("passport.pdf");

    await user.click(rtl.getByRole("button", { name: "Preview" }));
    await waitFor(() =>
      expect(fetchDocumentBlobUrl).toHaveBeenCalledWith("customers", "cu1", "d1"),
    );
    expect(await rtl.findByTitle("passport.pdf")).toBeInTheDocument(); // the <iframe>
  });

  it("downloads a document via a bearer-fetched blob", async () => {
    listDocuments.mockResolvedValue([DOC]);
    const user = userEvent.setup();
    render(<DocumentsPanel owner="customers" id="cu1" />);
    await rtl.findByText("passport.pdf");

    await user.click(rtl.getByRole("button", { name: "Download" }));
    await waitFor(() =>
      expect(fetchDocumentBlobUrl).toHaveBeenCalledWith("customers", "cu1", "d1"),
    );
  });

  it("ignores a stale in-flight load when id changes (no cross-record clobber)", async () => {
    const resolvers: Record<string, (v: unknown) => void> = {};
    listDocuments.mockImplementation(
      (_owner: string, id: string) => new Promise((res) => { resolvers[id] = res; }),
    );
    const onCount = vi.fn();
    const { rerender } = render(
      <DocumentsPanel owner="customers" id="A" onCountChange={onCount} />,
    );
    // switch to B while A's request is still in flight
    rerender(<DocumentsPanel owner="customers" id="B" onCountChange={onCount} />);
    // B resolves first (1 doc), then the stale A resolves later (3 docs)
    await act(async () => resolvers["B"]([{ ...DOC, id: "b1" }]));
    await act(async () => resolvers["A"]([DOC, DOC, DOC]));
    // the stale A resolve must be ignored — badge reflects B, never 3
    await waitFor(() => expect(onCount).toHaveBeenLastCalledWith(1));
    expect(onCount).not.toHaveBeenCalledWith(3);
  });

  it("resets the count badge to 0 when a reload fails", async () => {
    const onCount = vi.fn();
    listDocuments.mockResolvedValueOnce([DOC]).mockRejectedValueOnce(new Error("Gateway 500"));
    const { rerender } = render(
      <DocumentsPanel owner="customers" id="A" onCountChange={onCount} />,
    );
    await waitFor(() => expect(onCount).toHaveBeenCalledWith(1));
    rerender(<DocumentsPanel owner="customers" id="B" onCountChange={onCount} />);
    await waitFor(() => expect(onCount).toHaveBeenLastCalledWith(0));
  });

  it("surfaces the too-large copy when the upload is rejected 413", async () => {
    uploadDocument.mockRejectedValue(new Error("Gateway 413: file too large"));
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <DocumentsPanel owner="customers" id="cu1" />
      </ToastProvider>,
    );
    await rtl.findByText(/No documents attached/i);

    await user.upload(rtl.getByLabelText("Choose a file (PDF, JPEG, PNG)"), pdf());
    await user.click(rtl.getByRole("button", { name: "Upload" }));

    expect(await rtl.findByText(/too large/i)).toBeInTheDocument();
  });
});
