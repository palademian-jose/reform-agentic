const form = document.querySelector("#order");
const status = document.querySelector("#status");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  status.textContent = "Sending your order";

  const response = await fetch("/api/order", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: form.elements.name.value, address: form.elements.address.value }),
  });

  if (!response.ok) {
    status.textContent = "Something went wrong.";
    return;
  }

  const order = await response.json();
  status.textContent = `Order placed. Your number is ${order.id}.`;
});
