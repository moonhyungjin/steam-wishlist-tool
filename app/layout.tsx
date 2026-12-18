import type { Metadata, Viewport } from "next";
import { Analytics } from "@vercel/analytics/next";
import "./globals.css";
// Feature styles kept out of globals.css; their order here is their cascade order.
import "./styles/roulette.css";
import "./styles/purchase.css";
import { HOME_OG_IMAGE, SITE_URL } from "./siteMeta";
export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: "My Steam Wishlist",
  description: "Steam 찜목록 할인·최저가와 라이브러리를 한눈에",
  openGraph: {
    title: "My Steam Wishlist",
    description: "Steam 찜목록 할인·최저가와 라이브러리를 한눈에",
    siteName: "My Steam Wishlist",
    type: "website",
    images: [HOME_OG_IMAGE],
  },
  twitter: { card: "summary_large_image", images: [HOME_OG_IMAGE.url] },
};
// Without this, mobile browsers assume a ~980px desktop-width page and scale the whole thing down
// to fit the screen - everything renders tiny instead of actually reflowing at phone width.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#0f1720",
};
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ko">
      <body>
        {children}
        <Analytics />
      </body>
    </html>
  );
}
