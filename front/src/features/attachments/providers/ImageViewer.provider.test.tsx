import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ChatImage } from "@/features/attachments/components/ChatImage.component";
import { ImageViewerProvider } from "@/features/attachments/providers/ImageViewer.provider";

describe("ImageViewerProvider — comentário ainda sendo enviado", () => {
  function renderTwoImages() {
    const pendingSend = { resolve: (): void => undefined };
    const sent = new Promise<void>((resolve) => { pendingSend.resolve = resolve; });
    render(
      <ImageViewerProvider sendChatMessage={() => sent}>
        <div data-testid="conversation">
          <ChatImage src="/a.png" imagePath="/a.png" displayName="A" fallback={null} />
          <ChatImage src="/b.png" imagePath="/b.png" displayName="B" fallback={null} />
        </div>
      </ImageViewerProvider>,
    );
    const openImage = (name: string) => fireEvent.click(within(screen.getByTestId("conversation")).getByAltText(name));
    const commentField = () => screen.getByTestId("image-viewer-comment");
    const type = (text: string) => fireEvent.change(commentField(), { target: { value: text } });
    openImage("A");
    type("primeiro comentário");
    fireEvent.keyDown(commentField(), { key: "Enter" });
    return { pendingSend, openImage, commentField, type };
  }

  it.each([["outra imagem", "B"], ["a mesma imagem", "A"]])(
    "o fim do envio não fecha %s aberta depois, nem apaga o que se digitava",
    async (_reopened, name) => {
      const { pendingSend, openImage, commentField, type } = renderTwoImages();
      fireEvent.keyDown(screen.getByTestId("image-viewer"), { key: "Escape" });
      await waitFor(() => expect(screen.queryByTestId("image-viewer")).not.toBeInTheDocument());
      openImage(name);
      type("segundo comentário");

      await act(async () => { pendingSend.resolve(); });

      expect(commentField()).toHaveValue("segundo comentário");
    },
  );

  it("a mesma imagem reaberta antes de a janela sumir da tela começa vazia e não fecha com o envio anterior", async () => {
    const { pendingSend, openImage, commentField, type } = renderTwoImages();
    openImage("A");
    expect(commentField()).toHaveValue("");
    type("segundo comentário");

    await act(async () => { pendingSend.resolve(); });

    expect(commentField()).toHaveValue("segundo comentário");
  });

  it("o fim do envio fecha a janela da imagem comentada", async () => {
    const { pendingSend } = renderTwoImages();
    await act(async () => { pendingSend.resolve(); });
    await waitFor(() => expect(screen.queryByTestId("image-viewer")).not.toBeInTheDocument());
  });
});
