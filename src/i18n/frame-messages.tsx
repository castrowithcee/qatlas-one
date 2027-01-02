import { NextIntlClientProvider } from "next-intl";
import { loadMessages } from "./messages";
import { requestLocale } from "./request-locale";

/** Gives the browser the texts of the frame, the navigation and the hover cards, and no others. */
export async function FrameMessages({
  children,
}: {
  children: React.ReactNode;
}) {
  const locale = await requestLocale();
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={await loadMessages(locale, ["frame", "cards"])}
    >
      {children}
    </NextIntlClientProvider>
  );
}
