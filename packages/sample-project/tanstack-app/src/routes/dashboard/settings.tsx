import { useNavigate } from "@tanstack/react-router";

export default function Settings() {
  const navigate = useNavigate();
  return (
    <button onClick={() => navigate({ to: "/dashboard" })}>Back</button>
  );
}
