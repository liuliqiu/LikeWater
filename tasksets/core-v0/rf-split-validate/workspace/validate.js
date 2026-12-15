function validateUser(user) {
  const errors = [];
  if (!user.name || user.name.trim().length < 2) errors.push("name");
  if (!user.email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(user.email)) errors.push("email");
  if (!Number.isInteger(user.age) || user.age < 0 || user.age > 150) errors.push("age");
  return errors;
}
module.exports = { validateUser };
