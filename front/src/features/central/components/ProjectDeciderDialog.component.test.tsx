import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ProjectDecider } from "@/api/types";
import { ProjectDeciderDialog } from "@/features/central/components/ProjectDeciderDialog.component";
import { setLanguage } from "@/i18n";
import { get, put } from "@/lib/api";
import { apiReject, renderApp, setupState } from "@/test/render";

vi.mock("@/lib/api", () => ({
  api: { interceptors: { response: { use: vi.fn() } } },
  setUnauthorizedHandler: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

const DECIDER_URL = "/projects/p1/decider";
const ROBIN = { id: "u2", username: "robin" };
const KIM = { id: "u3", username: "kim" };

function serveDecider(response: ProjectDecider | Error): void {
  vi.mocked(get).mockImplementation((url: string) => {
    if (url === "/setup/state") return Promise.resolve(setupState());
    if (url === "/auth/me") return Promise.resolve({ user: { id: "u1", username: "sam", role: "owner" } });
    if (url === DECIDER_URL) return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
}

function renderDialog() {
  return renderApp(<ProjectDeciderDialog project={{ id: "p1", name: "storefront" }} open onOpenChange={vi.fn()} />);
}

describe("ProjectDeciderDialog", () => {
  beforeEach(() => {
    setLanguage("en");
    vi.mocked(put).mockReset();
  });

  it("mostra quem decide hoje entre quem trabalha no projeto, e grava a escolha nova", async () => {
    serveDecider({ decider: ROBIN, candidates: [ROBIN, KIM] });
    vi.mocked(put).mockResolvedValue({ decider: KIM, candidates: [ROBIN, KIM] });
    renderDialog();

    const dialog = await screen.findByRole("dialog", { name: "Who decides in storefront" });
    const select = await within(dialog).findByRole("combobox", { name: "Who decides" });
    expect(select).toHaveValue("u2");
    expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual(["Nobody (requests are refused)", "robin", "kim"]);

    await userEvent.selectOptions(select, "u3");

    expect(vi.mocked(put).mock.calls).toEqual([[DECIDER_URL, { userId: "u3" }]]);
    expect(await within(dialog).findByRole("combobox", { name: "Who decides" })).toHaveValue("u3");
  });

  it("tira quem decide ao escolher ninguém", async () => {
    serveDecider({ decider: ROBIN, candidates: [ROBIN] });
    vi.mocked(put).mockResolvedValue({ decider: null, candidates: [ROBIN] });
    renderDialog();

    await userEvent.selectOptions(await screen.findByRole("combobox", { name: "Who decides" }), "");

    expect(vi.mocked(put).mock.calls).toEqual([[DECIDER_URL, { userId: null }]]);
  });

  it("trava a escolha enquanto grava e mostra o motivo quando a gravação é recusada", async () => {
    serveDecider({ decider: null, candidates: [ROBIN] });
    vi.mocked(put).mockRejectedValue(apiReject(400, "this person does not work on this project"));
    renderDialog();

    const select = await screen.findByRole("combobox", { name: "Who decides" });
    expect(select).toHaveValue("");
    await userEvent.selectOptions(select, "u2");

    expect(await screen.findByRole("alert")).toHaveTextContent("The choice was not saved: this person does not work on this project");
    expect(screen.getByRole("combobox", { name: "Who decides" })).toHaveValue("");
  });

  it("diz o que falta quando ninguém mais trabalha no projeto", async () => {
    serveDecider({ decider: null, candidates: [] });
    renderDialog();

    expect(await screen.findByText("Nobody else works on this project yet. Share the project with the person first.")).toBeInTheDocument();
  });

  it("avisa quando não consegue ler quem decide, e tenta de novo", async () => {
    serveDecider(apiReject(500, "the board is unreadable"));
    renderDialog();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("the board is unreadable");

    serveDecider({ decider: null, candidates: [ROBIN] });
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("combobox", { name: "Who decides" })).toBeInTheDocument();
  });
});
