import animate from "tailwindcss-animate";

/** @type {import('tailwindcss').Config} */
export default {
  darkMode: ["class", '[data-theme="dark"]'],
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        sans: ["var(--font-sans)"],
        mono: ["var(--font-mono)"],
      },
      colors: {
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
        dormant: "hsl(var(--dormant))",
      },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
        // The "está digitando" dots — the Aceternity LoaderOne motion (y: [0, -n, 0], ease-in-out,
        // 1s loop, staggered 0.2s per dot), done in CSS so the chat ships no animation library.
        "typing-dot": {
          "0%, 100%": { transform: "translateY(0)", opacity: "0.45" },
          "50%": { transform: "translateY(-3px)", opacity: "1" },
        },
        // A barra do /compact: o CLI não diz quanto falta, então ela é INDETERMINADA — um trecho
        // que corre de ponta a ponta, como o "carregando" do terminal.
        "compact-slide": {
          "0%": { transform: "translateX(-100%)" },
          "100%": { transform: "translateX(250%)" },
        },
        "fleet-gather": {
          "0%, 100%": { transform: "translateY(0) scale(0.92)", opacity: "0.35" },
          "40%": { transform: "translateY(-4px) scale(1)", opacity: "1" },
        },
        // external: a entrada de mensagem do Telegram Web A (Ajaxy/telegram-tt, MessageList.scss .Message:not(.open))
        "message-arrival": {
          from: { transform: "scale(0.8)", opacity: "0" },
          to: { transform: "none", opacity: "1" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
        "typing-dot": "typing-dot 1s ease-in-out infinite",
        "compact-slide": "compact-slide 1.4s ease-in-out infinite",
        "fleet-gather": "fleet-gather 1.76s ease-in-out infinite",
        "message-arrival": "message-arrival 0.2s ease both",
      },
    },
  },
  plugins: [animate],
};
