import type { Metadata } from "next";
import { OperatorConsole } from "@/components/operator-console";

export const metadata: Metadata = {
  title: "Operator Console — Factory Floor Interlock",
  description:
    "Live junction telemetry, safety interlocks, manual/emergency controls and audit history.",
};

export default function Home() {
  return <OperatorConsole />;
}
