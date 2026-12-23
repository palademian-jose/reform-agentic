const cart = JSON.parse(localStorage.getItem("cart") ?? "[]");

function showCart() {
  const count = cart.reduce((total, line) => total + line.quantity, 0);
  document.querySelector("#cart-link").textContent = `Cart: ${count} ${count === 1 ? "item" : "items"}`;
}

function addToCart(product) {
  const line = cart.find((entry) => entry.id === product.id);
  line.quantity += 1;
  localStorage.setItem("cart", JSON.stringify(cart));
  showCart();
}

function productCard(product) {
  const item = document.createElement("li");
  item.innerHTML = `<h2>${product.name}</h2><p>${product.note}</p><p class="price">฿${product.price}</p>`;
  const button = document.createElement("button");
  button.textContent = `Add ${product.name}`;
  button.addEventListener("click", () => addToCart(product));
  item.append(button);
  return item;
}

async function start() {
  showCart();
  const response = await fetch("/api/products");
  const products = await response.json();
  document.querySelector("#products").append(...products.map(productCard));
}

start();
