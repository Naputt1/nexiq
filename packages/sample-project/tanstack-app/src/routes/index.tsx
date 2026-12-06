import { Link } from "@tanstack/react-router";

export default function Home() {
  return (
    <nav>
      <Link to="/about">About</Link>
      <Link to="/dashboard">Dashboard</Link>
    </nav>
  );
}
