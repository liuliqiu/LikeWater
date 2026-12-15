function slugify(text) {
  return text.trim().toLowerCase().replace(/ /g, "-");
}
module.exports = { slugify };
