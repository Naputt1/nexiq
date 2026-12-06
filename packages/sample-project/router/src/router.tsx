import { createBrowserRouter, useNavigate, Navigate } from "react-router";
import { Home, About, User, NotFound } from "./pages.tsx";
import { App } from "./App.tsx";

export const router = createBrowserRouter([
  {
    path: "/",
    element: <App />,
    children: [
      { index: true, element: <Home /> },
      { path: "about", element: <About /> },
      {
        path: "users/:userId",
        element: <User userId="1" />,
        children: [{ path: "profile", element: <Home /> }],
      },
      { path: "*", element: <NotFound /> },
    ],
  },
]);

export function GoAbout() {
  const navigate = useNavigate();
  return <button onClick={() => navigate("/about")}>About</button>;
}

export function RedirectHome() {
  return <Navigate to="/" replace />;
}
