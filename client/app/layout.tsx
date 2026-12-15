import type { Metadata, Viewport } from "next";
import Script from "next/script";
import { Poppins } from "next/font/google";
import "./globals.css";
import { AuthProvider } from "@/contexts/AuthContext";
import { ThemeProvider } from "@/contexts/ThemeContext";
import { AppToaster } from "@/components/AppToaster";
import { HeartbeatManager } from "@/components/HeartbeatManager";
import { ServiceWorkerRegistration } from "@/components/ServiceWorkerRegistration";

const poppins = Poppins({
  subsets: ["latin"],
  weight: ["300", "400", "500", "600", "700", "800"],
  display: "swap",
  variable: "--font-poppins",
});

export const viewport: Viewport = {
  themeColor: "#27316f",
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
};

export const metadata: Metadata = {
  title: "Ai Voice Analysis - Asset Tree Homes",
  description: "AI-powered analysis for real estate sales calls",
  manifest: "/site.webmanifest",
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "Ai Voice Analysis",
  },
  icons: {
    icon: [
      { url: "/favicon.ico" },
      { url: "/favicon-16x16.png", sizes: "16x16", type: "image/png" },
      { url: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
      { url: "/android-chrome-192x192.png", sizes: "192x192", type: "image/png" },
      { url: "/android-chrome-512x512.png", sizes: "512x512", type: "image/png" },
    ],
    shortcut: ["/favicon.ico"],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className={`${poppins.variable} antialiased`} suppressHydrationWarning>
        <ThemeProvider>
          <AuthProvider>
            <HeartbeatManager />
            <ServiceWorkerRegistration />
            {children}
            <AppToaster />
          </AuthProvider>
        </ThemeProvider>
        <link rel="stylesheet" href="https://belvedere.assettreehomes.com/ath-motion.css" />
        <Script src="https://belvedere.assettreehomes.com/ath-motion.js" strategy="afterInteractive" />
      </body>
    </html>
  );
}
