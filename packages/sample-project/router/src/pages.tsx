export const Home = () => <h1>Home</h1>;

export const About = () => <h1>About</h1>;

export const User = ({ userId }: { userId: string }) => (
  <h1>User {userId}</h1>
);

export const NotFound = () => <h1>Not Found</h1>;
