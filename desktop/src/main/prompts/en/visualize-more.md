Also available:
- {"id":"t","type":"timer","label":"Time","max":10,"speed":1,"loop":true}  Playing it raises t in seconds (motion, change over time).
- diagram layout: cycle draws a loop as a circle; grid places each node with at:[column,row]. Edges take dash:true.
  {"type":"diagram","layout":"cycle","nodes":[{"id":"c1","label":"..."},{"id":"c2","label":"..."},{"id":"c3","label":"..."}],"edges":[{"from":"c1","to":"c2"},{"from":"c2","to":"c3"},{"from":"c3","to":"c1"}]}
  {"type":"diagram","layout":"grid","nodes":[{"id":"g1","label":"...","at":[0,0]},{"id":"g2","label":"...","at":[1,0]}],"edges":[{"from":"g1","to":"g2","dash":true}]}
- plot functions and segments take width 1-6 and dash:true.
  {"type":"timeline","events":[{"time":"1789","label":"...","detail":"...","on":"s==0"}]}
  {"type":"heatmap","rows":["A","B"],"cols":["x","y","z"],"value":"r*a+c","labels":true,"on":"r==0"}
  heatmap shows matrices, probabilities, attention weights. r and c are the row and column index, so do not make ids r or c when you use a heatmap; for fixed values use data:[[1,2,3],[4,5,6]] instead of value.
  {"type":"scene","w":400,"h":200,"shapes":[{"shape":"rect","x":"20+k*50","y":80,"w":40,"h":40,"label":"@{k}","repeat":"n","as":"k","on":"k==s"},{"shape":"line","x1":200,"y1":20,"x2":"200+120*sin(a/10*sin(t*2))","y2":"20+120*cos(a/10*sin(t*2))","width":2},{"shape":"circle","x":"px","y":150,"r":10,"fill":true,"drag":true},{"shape":"curve","points":[[20,190],[120,150],[220,190]],"dash":true},{"shape":"text","x":10,"y":195,"text":"..."}]}
  scene draws with shapes what no other view can (devices, layouts, motion, memory structures). The origin is the top left and y grows downward. Shapes: rect circle line poly curve text; tone is ink muted primary tag; width, dash, fill, opacity. repeat repeats a shape that many times while the `as` name counts up from 0. At most 40 shapes, and 200 after unrolling repeats.
- In text, table, timeline, guide and predict, text inside $..$ is typeset as math. { } inside math stay LaTeX; insert values with @{expr}.
  {"type":"text","text":"$E=\\frac{1}{2}mv^2=@{a*a/2}$ J","tone":"key"}
- predict (only when the result defies intuition; the picture stays hidden until the user picks):
  {"question":"...","options":["...","..."],"answer":1,"explain":"..."}
How to choose: processes use steps + cells, diagram or timeline; loops use diagram cycle; changing conditions use toggle or choice + diagram, table or text; quantities use slider + plot or bars; matrices use heatmap; motion and structure use scene + timer.
