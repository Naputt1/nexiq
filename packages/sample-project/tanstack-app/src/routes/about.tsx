import { Link } from "@tanstack/react-router";

export default function About() {
  return (
    <div>
      <h1>About</h1>
      <Link to="/">Home</Link>
      <Link to="/dashboard/settings">Settings</Link>
    </div>
  );
}
