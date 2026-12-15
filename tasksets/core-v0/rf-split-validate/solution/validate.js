function validateName(user) {
  return Boolean(user.name) && user.name.trim().length >= 2;
}
function validateEmail(user) {
  return Boolean(user.email) && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(user.email);
}
function validateAge(user) {
  return Number.isInteger(user.age) && user.age >= 0 && user.age <= 150;
}
function validateUser(user) {
  const errors = [];
  if (!validateName(user)) errors.push("name");
  if (!validateEmail(user)) errors.push("email");
  if (!validateAge(user)) errors.push("age");
  return errors;
}
module.exports = { validateName, validateEmail, validateAge, validateUser };
