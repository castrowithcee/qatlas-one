import { NextIntlClientProvider } from "next-intl";
import { loadMessages, type MessageArea } from "./messages";
import { requestLocale } from "./request-locale";

/** Gives the browser the texts of the frame, the navigation and the hover cards, and those of the areas named. */
export async function FrameMessages({
  more = [],
  children,
}: {
  more?: MessageArea[];
  children: React.ReactNode;
}) {
  const locale = await requestLocale();
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={await loadMessages(locale, ["frame", "cards", ...more])}
    >
      {children}
    </NextIntlClientProvider>
  );
}
