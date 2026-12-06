import { Routes, Route, Link } from "react-router";
import { Home, About, User, NotFound } from "./pages.tsx";

export function App() {
  return (
    <div>
      <nav>
        <Link to="/">Home</Link>
        <Link to="/about">About</Link>
        <Link to="/users/42">User 42</Link>
      </nav>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/about" element={<About />} />
        <Route path="/users/:userId" element={<User userId="1" />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </div>
  );
}
