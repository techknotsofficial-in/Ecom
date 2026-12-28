import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Contact from "@/pages/Contact";

vi.mock("@/components/PageShell", () => ({
  default: ({ title, children }: { title: string; children: React.ReactNode }) => (
    <div>
      <h1>{title}</h1>
      {children}
    </div>
  ),
}));

describe("Contact F-08 truthful direct support channels", () => {
  it("renders honest support notice and verified channels without fake contact form or confirmation copy", () => {
    const { container } = render(
      <MemoryRouter>
        <Contact />
      </MemoryRouter>
    );

    expect(screen.getByText(/Online contact form submissions are currently unavailable/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Email support@volkitz\.in/i })).toHaveAttribute(
      "href",
      "mailto:support@volkitz.in"
    );
    expect(screen.getByRole("link", { name: /Call \+91 91767 47268/i })).toHaveAttribute(
      "href",
      "tel:+919176747268"
    );
    expect(screen.getAllByText(/9:00 AM – 6:00 PM IST/i).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/10:00 AM – 6:30 PM IST/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Phone & WhatsApp/i)).not.toBeInTheDocument();

    expect(screen.queryByRole("button", { name: /Submit Message/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Message Received/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Thank You! Message Submitted/i)).not.toBeInTheDocument();
    expect(container.querySelector("form")).toBeNull();
    expect(container.querySelector('a[href*="wa.me"]')).toBeNull();
  });
});
