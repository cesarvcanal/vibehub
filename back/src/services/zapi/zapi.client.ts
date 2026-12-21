export interface ZapiTextMessage {
  instanceUrl: string;
  clientToken: string;
  phone: string;
  message: string;
  timeoutMs: number;
}

export const zapiClient = {
  async requestSendText({ instanceUrl, clientToken, phone, message, timeoutMs }: ZapiTextMessage): Promise<Response> {
    try {
      return await fetch(`${instanceUrl}/send-text`, {
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "Content-Type": "application/json", "Client-Token": clientToken },
        body: JSON.stringify({ phone, message }),
      });
    } catch (error) {
      throw new Error(`Z-API could not be reached (${(error as Error).name})`);
    }
  },

  async sendText(textMessage: ZapiTextMessage): Promise<void> {
    const response = await zapiClient.requestSendText(textMessage);
    if (!response.ok) throw new Error(`Z-API refused the message (status ${response.status})`);
  },
};
